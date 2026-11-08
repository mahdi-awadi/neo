// W5 T25: the worker deploy tools (spec §9, AC C.1, 5.2.15 tool half). Attachment matrix, per-call refusals, the health
// cache, the logs gate and filter, propose, Codex registration, and no secret in any answer.
import { describe, expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { registeredCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import type { Caller, DeployRunner, DeployStatusView, ProposeInput } from "../src/engine/deploy-runner";
import { neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { CONSULT_CHAT } from "../src/engine/consult";
import { createMeter } from "../src/engine/budget";
import { CUSTOMER_CHAT, REPLAY_CHAT } from "../src/engine/chats";
import { DEPLOY_PROPOSE_TOOL, deployTools } from "../src/engine/deploy-tools";
import { fakeTransport, type CallResult } from "../src/engine/host-transport";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { openLedger } from "../src/engine/ledger";
import { createProjectRegistry } from "../src/engine/project-registry";
import { createRegistry } from "../src/engine/registry";
import { REPLAY_DEPS_CLASS, replayToolDeps } from "../src/engine/replay";
import { openTrustStore } from "../src/engine/trust";

type Reply = { content: Array<{ type: string; text: string }>; isError?: boolean };
type Tool = { handler: (a: unknown, extra?: unknown) => Promise<Reply> };
const toolsOf = (s: Record<string, unknown>): Record<string, Tool> =>
  (s.neo as { instance: { _registeredTools: Record<string, Tool> } }).instance._registeredTools;
const text = (r: Reply): string => r.content.map((c) => c.text).join("\n");
const names = (s: Record<string, unknown>): string[] => Object.keys(toolsOf(s)).filter((n) => n.startsWith("deploy_")).sort();

const KEY = "/root/.ssh/deploy-key-prod-1";
const HK = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabcSECRETHOSTKEY";
const D = (c: string) => `sha256:${c.repeat(64)}`;
const rawHost = (env: "dev" | "prod"): RawHost => ({
  env, local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: KEY, hostKey: HK },
});
const rawEnv = (host: string): RawEnvironment => ({
  host, owner: "neo", fromBranch: "main", domains: [], deployedVersionPath: "version", imageTag: "{sha7}", identity: "label", prodConfigGlobs: [],
});
const registry = () => createProjectRegistry(
  { hosts: { "dev-1": rawHost("dev"), "prod-1": rawHost("prod") }, projects: { shop: { environments: { dev: rawEnv("dev-1"), prod: rawEnv("prod-1") } }, blog: { environments: { dev: rawEnv("prod-1") } } } },
  { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" },
);
const answer = (verb: "health" | "logs", data: unknown): CallResult => ({ ok: true, res: { v: 1, ok: true, verb, opId: "x", data, shim: { version: "1", build: "b" } } });
const HEALTH = {
  services: [{ service: "api", state: "running", health: "healthy", restarts: 1, image: `repo/api@${D("a")}`, http: [{ url: "http://x/health?token=abc", status: 200, ok: true, ms: 5 }] }],
  counters: { requests: 10, errors: 1 },
};
const PLANTED = ["hunter2", "hunter2"].join("");
const SECRET_LINE = ["login with password", PLANTED, "for admin"].join("=");

function build(over: { cfg?: Partial<DeployCfg>; logs?: string[]; prodTelemetry?: "never" | "redacted"; pii?: RegExp[]; fail?: boolean; checked?: (host: string) => boolean } = {}) {
  const proposals: Array<{ p: ProposeInput; c: Caller }> = [];
  const cfg: DeployCfg = { ...DEFAULT_DEPLOY_CFG, enabled: true, ...over.cfg };
  const transport = fakeTransport((_h, verb) => {
    if (over.fail) return { ok: false, error: { kind: "key", detail: `bad key ${KEY} ${HK}` } };
    return verb === "logs" ? answer("logs", { lines: over.logs ?? ["a line"], truncated: false }) : answer("health", HEALTH);
  });
  let t = 1_000_000;
  const view: DeployStatusView = {
    frozen: false,
    targets: [{
      project: "shop", env: "prod", host: "prod-1", owner: "neo", hostFrozen: false, hostReachable: true,
      live: { sha: "9f8e7d6a".repeat(5), digests: { api: D("a") }, at: t - 5 * 60_000 }, open: { id: 42, state: "proposed" },
      recent: [{ id: 41, state: "live", sha: "1a2b3c4d".repeat(5), at: t - 3_600_000 }],
    }],
  };
  const runner: Pick<DeployRunner, "propose" | "status"> = {
    async propose(p, c) {
      proposals.push({ p, c });
      return { ok: true, id: 42, state: "proposed", text: "Proposed #42. The operator approves or rejects it on its card; nothing changes on the server before that." };
    },
    status: () => view,
  };
  const deploy = {
    runner, registry: registry(), transport, cfg: () => cfg, hostChecked: over.checked ?? (() => true), prodTelemetry: () => over.prodTelemetry ?? "never",
    ...(over.pii ? { piiPatterns: () => over.pii as RegExp[] } : {}), now: () => t,
  };
  const deps: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny", deploy,
  };
  return { deps, deploy, transport, proposals, tick: (ms: number) => { t += ms; } };
}
const worker = (d: DispatchDeps, chat = 7, extra: Record<string, unknown> = {}) =>
  neoMcpServers(d, chat, { dispatch: false, folder: "/work/shop", projectName: "shop", sessionId: "s1", orderId: "o1", ...extra });
const call = (s: Record<string, unknown>, name: string, args: Record<string, unknown>) => toolsOf(s)[name]!.handler(args);

describe("attachment", () => {
  test("a project session, a dispatch run and the company get all four tools", () => {
    const { deps } = build();
    expect(names(worker(deps))).toEqual(["deploy_health", "deploy_logs", "deploy_propose", "deploy_status"]);
    expect(names(neoMcpServers(deps, 7, { dispatch: true, folder: "/work/company" }))).toHaveLength(4);
  });
  test("off unless deploy.enabled, without the dep, or with no target for the project", () => {
    expect(names(worker(build({ cfg: { enabled: false } }).deps))).toEqual([]);
    const { deps } = build();
    expect(names(worker({ ...deps, deploy: undefined }))).toEqual([]);
    expect(names(neoMcpServers(deps, 7, { dispatch: false, folder: "/work/other", projectName: "other" }))).toEqual([]);
  });
  test("a side lane gets the three read tools only", () => {
    expect(names(worker(build().deps, -5, { deploySide: true }))).toEqual(["deploy_health", "deploy_logs", "deploy_status"]);
  });
  test("never on consult, the customer chat or a replay chat", () => {
    const { deps } = build();
    expect(names(neoMcpServers(deps as never, CONSULT_CHAT, { profile: "consult", dispatch: false, folder: "/work/shop", projectName: "shop" }))).toEqual([]);
    expect(names(neoMcpServers(deps, CUSTOMER_CHAT, { dispatch: true, folder: "/work/shop", projectName: "shop" }))).toEqual([]);
    expect(names(worker(deps, REPLAY_CHAT))).toEqual([]);
  });
  test("ingress and a replay strip the dep", () => {
    const { deps } = build();
    expect(ingressToolDeps({ ...deps, cfg: { workRoot: "/work" }, neoFolder: "/home/neo" } as unknown as IngressDeps).deploy).toBeUndefined();
    expect(REPLAY_DEPS_CLASS.deploy).toBe("stripped");
    expect(replayToolDeps(deps, { reply: () => {}, report: () => {}, intervention: () => {} } as never).deploy).toBeUndefined();
  });
  test("a Codex dispatch registers all four names on its bridge", () => {
    const reg = registeredCodexMcpTools(worker(build().deps).neo as never)!;
    for (const n of ["deploy_status", "deploy_health", "deploy_logs", "deploy_propose"]) expect(reg).toContain(n);
  });
});

describe("refusals", () => {
  test("a customer-driven session is refused on every tool, with no host contact", async () => {
    const b = build();
    const info = b.deps.registry.add({ id: "o9", folder: "/work/shop" } as never);
    b.deps.registry.markCustomerDriven(info.id);
    const s = worker(b.deps, 7, { sessionId: info.id });
    for (const [n, a] of [["deploy_status", {}], ["deploy_health", { env: "prod" }], ["deploy_logs", { env: "dev", service: "api" }], ["deploy_propose", { env: "prod", reason: "x" }]] as const) {
      const r = await call(s, n, a);
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("customer input");
    }
    expect(b.transport.calls).toHaveLength(0);
    expect(b.proposals).toHaveLength(0);
  });
  test("a project worker naming another project is refused; the company may name any", async () => {
    const b = build();
    const r = await call(worker(b.deps), "deploy_propose", { project: "other", env: "prod", reason: "x" });
    expect(r.isError).toBe(true);
    expect(b.proposals).toHaveLength(0);
    expect((await call(worker(b.deps), "deploy_health", { project: "other", env: "prod" })).isError).toBe(true);
    const co = neoMcpServers(b.deps, 7, { dispatch: true, folder: "/work/company", sessionId: "c1", orderId: "oc" });
    await call(co, "deploy_propose", { project: "shop", env: "prod", reason: "x" });
    expect(b.proposals[0]!.c.kind).toBe("company");
    expect((await call(co, "deploy_health", { env: "prod" })).isError).toBe(true); // company must name the project
  });
  test("an unknown environment is a plain refusal", async () => {
    const r = await call(worker(build().deps), "deploy_health", { env: "staging" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("no staging environment");
  });
});

describe("deploy_status", () => {
  test("shows live version, age, host, open proposal and recent deploys; no host call", async () => {
    const b = build();
    const t = text(await call(worker(b.deps), "deploy_status", {}));
    expect(t).toContain("shop prod");
    expect(t).toContain("9f8e7d6");
    expect(t).toContain("5 min ago");
    expect(t).toContain("#42 (proposed)");
    expect(t).toContain("#41 live");
    expect(b.transport.calls).toHaveLength(0);
  });
});

describe("deploy_health", () => {
  test("renders services, no URL or log text, and serves the cache within healthMinIntervalMs", async () => {
    const b = build();
    const s = worker(b.deps);
    const first = text(await call(s, "deploy_health", { env: "prod" }));
    expect(first).toContain("api: running, healthy, restarts 1");
    expect(first).toContain("http 200");
    expect(first).not.toContain("token");
    b.tick(1_000);
    const second = text(await call(worker(b.deps), "deploy_health", { env: "prod" }));
    expect(second).toContain("last reading");
    expect(b.transport.calls.filter((c) => c.verb === "health")).toHaveLength(1);
    b.tick(DEFAULT_DEPLOY_CFG.healthMinIntervalMs);
    await call(s, "deploy_health", { env: "prod" });
    expect(b.transport.calls.filter((c) => c.verb === "health")).toHaveLength(2);
  });
  test("a failed call is not cached, and shows no key path or host key", async () => {
    const b = build({ fail: true });
    const r = await call(worker(b.deps), "deploy_health", { env: "prod" });
    expect(r.isError).toBe(true);
    await call(worker(b.deps), "deploy_health", { env: "prod" });
    expect(b.transport.calls).toHaveLength(2);
    expect(text(r)).not.toContain(KEY);
    expect(text(r)).not.toContain("SECRETHOSTKEY");
  });
});

describe("deploy_logs", () => {
  test("production and staging are refused under prodTelemetry never, with no host call", async () => {
    const b = build();
    const r = await call(worker(b.deps), "deploy_logs", { env: "prod", service: "api" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("prodTelemetry");
    expect(b.transport.calls).toHaveLength(0);
  });
  test("dev logs come back bounded", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const b = build({ logs: lines, cfg: { logs: { maxLines: 10, maxChars: 40 } } });
    const r = text(await call(worker(b.deps), "deploy_logs", { env: "dev", service: "api", lines: 500 }));
    expect(r).toContain("cut to the limit");
    expect(r.split("\n").slice(1).join("\n").length).toBeLessThanOrEqual(40);
  });
  test("under redacted, prod logs are still refused: they are free text, and prod telemetry allows structured fields only (ADR-0087)", async () => {
    const b = build({ prodTelemetry: "redacted", logs: ["ok one", "ok two"] });
    const r = await call(worker(b.deps), "deploy_logs", { env: "prod", service: "api" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("structured fields only");
    expect(text(r)).not.toContain("ok one");
    expect(b.transport.calls).toHaveLength(0);
  });
  test("a dev environment on a prod host is prod: refused under redacted too, no host call", async () => {
    const b = build({ prodTelemetry: "redacted", logs: ["secret-free line"] });
    const co = neoMcpServers(b.deps, 7, { dispatch: true, folder: "/work/company", sessionId: "c1", orderId: "oc" });
    const r = await call(co, "deploy_logs", { project: "blog", env: "dev", service: "api" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("prod logs");
    expect(b.transport.calls).toHaveLength(0);
    const ok = await call(co, "deploy_logs", { project: "shop", env: "dev", service: "api" });
    expect(ok.isError).toBeUndefined();
  });
  test("dev logs still withhold secret lines", async () => {
    const b = build({ logs: ["ok one", SECRET_LINE, "ok two https://x.test/p?token=abc"] });
    const r = text(await call(worker(b.deps), "deploy_logs", { env: "dev", service: "api" }));
    expect(r).toContain("1 withheld");
    expect(r).not.toContain(PLANTED);
    expect(r).not.toContain("token=abc");
  });
});

describe("the first host check is the consent for any contact (spec §2)", () => {
  test("health and logs are refused with no host call until the host has a row", async () => {
    const b = build({ checked: () => false });
    for (const [n, a] of [["deploy_health", { env: "prod" }], ["deploy_logs", { env: "dev", service: "api" }]] as const) {
      const r = await call(worker(b.deps), n, a);
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("not been checked");
    }
    expect(b.transport.calls).toHaveLength(0);
  });
  test("once the host is checked the call goes through", async () => {
    const seen: string[] = [];
    const b = build({ checked: (h) => { seen.push(h); return true; } });
    expect((await call(worker(b.deps), "deploy_health", { env: "prod" })).isError).toBeUndefined();
    expect(seen).toEqual(["prod-1"]);
  });
});

describe("deploy_propose", () => {
  test("returns the runner's text and passes the worker caller from the session", async () => {
    const b = build();
    const r = await call(worker(b.deps), "deploy_propose", { env: "prod", reason: "fix rounding", ref: "ready", services: ["api"], breakGlass: { reason: "because" } });
    expect(text(r)).toContain("nothing changes on the server before that");
    expect(r.isError).toBeUndefined();
    expect(b.proposals[0]).toEqual({
      p: { project: "shop", env: "prod", reason: "fix rounding", ref: "ready", services: ["api"], breakGlass: { reason: "because" } },
      c: { kind: "worker", project: "shop", sessionId: "s1", orderId: "o1", customerDriven: false },
    });
  });
  test("the ref text says a sha or ready, and that a branch is refused", () => {
    const t = deployTools(build().deploy, { project: "shop", folder: "/work/shop", isCompany: false, proposeAllowed: true, customerDriven: () => false });
    const ref = (t.find((x) => x.name === DEPLOY_PROPOSE_TOOL) as unknown as { inputSchema: { ref: { description: string } } }).inputSchema.ref.description;
    expect(ref).toContain("A branch, a tag or HEAD~1 is refused");
    expect(ref).not.toContain("commit, branch");
  });
  test("a runner refusal is an error reply", async () => {
    const b = build();
    (b.deploy.runner as { propose: unknown }).propose = async () => ({ ok: false, text: "Refused: frozen." });
    const r = await call(worker(b.deps), "deploy_propose", { env: "prod", reason: "x" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("Refused: frozen.");
  });
  test("a thrown error is a plain refusal", async () => {
    const b = build();
    (b.deploy.runner as { propose: unknown }).propose = async () => { throw new Error(`boom ${KEY}`); };
    const r = await call(worker(b.deps), "deploy_propose", { env: "prod", reason: "x" });
    expect(r.isError).toBe(true);
    expect(text(r)).not.toContain(KEY);
  });
});

describe("a full fake deploy", () => {
  test("no answer carries a key path, a host key, an address or a token", async () => {
    const b = build({ prodTelemetry: "redacted" });
    const s = worker(b.deps);
    const all = [
      await call(s, "deploy_status", {}), await call(s, "deploy_health", { env: "prod" }),
      await call(s, "deploy_logs", { env: "prod", service: "api" }), await call(s, "deploy_propose", { env: "prod", reason: "x" }),
    ].map(text).join("\n");
    for (const bad of [KEY, "SECRETHOSTKEY", "203.0.113.10", "token=abc", "neo-deploy@"]) expect(all).not.toContain(bad);
  });
});
