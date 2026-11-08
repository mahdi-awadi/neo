// W5 T23: the prod rule set inside decide() (spec 7.2; AC 5.4.3, 5.4.4, 5.4.10-5.4.14). The strictest verdict wins;
// no policy set = today's decision; observe only notifies.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY_CFG, type PolicyCfg } from "../src/engine/deploy-cfg";
import { HELD_OUT_DENY, decide, setHeldOutRoots, setPolicy, strictest, type GovernorCtx } from "../src/engine/governor";
import { compilePolicy, type PolicyHit, type PolicyRegistry, type PolicyRow } from "../src/engine/policy";
import { buildCanUseTool, buildGovernorHook, type RunHandlers } from "../src/engine/session-runner";

const registry: PolicyRegistry = {
  endpoints: () => ({
    names: new Map([["prod-1", { env: "prod" as const }], ["203.0.113.10", { env: "prod" as const }]]),
    suffixes: [],
    dockerContexts: new Map([["main-ctx", "prod" as const]]),
    kubeContexts: new Map(),
  }),
  hosts: () => [],
};
const work = mkdtempSync(join(tmpdir(), "govpol-"));
const folder = join(work, "shop");
const trustedFolder = join(work, "prod-ops");
mkdirSync(folder, { recursive: true });
mkdirSync(trustedFolder, { recursive: true });

function make(mode: PolicyCfg["prodRules"], rows: PolicyRow[] = []) {
  return compilePolicy({
    registry, rows, neoEnv: false, engineOnlyPaths: [join(work, "data", "deploy")], deployUser: "neo-deploy", workRoot: work,
    cfg: { ...DEFAULT_POLICY_CFG, prodRules: mode, prodShellFolders: [trustedFolder] },
  });
}
const ctx = (f = folder): GovernorCtx => ({ folder: f, outOfFolderWrites: "allow" });
const sh = (command: string, f = folder, c: Partial<GovernorCtx> = {}) => decide("Bash", { command }, { ...ctx(f), ...c });

afterEach(() => setPolicy());

describe("effects", () => {
  test("ask is a fenced escalation; deny names the deploy tools; no policy = today's verdict", () => {
    const before = sh("docker --context main-ctx ps");
    expect(before).toEqual({ allow: true });
    setPolicy(make("enforce"));
    expect(sh("docker --context main-ctx ps")).toMatchObject({ fenced: true });
    const d = sh("docker context use main-ctx");
    expect("deny" in d && d.deny).toContain("deploy_propose");
    expect(sh("docker ps")).toEqual({ allow: true });
    setPolicy();
    expect(sh("docker --context main-ctx ps")).toEqual(before);
  });
  test("in a shell folder the hit is a plain escalation (trust may approve it)", () => {
    setPolicy(make("enforce"));
    const v = sh("docker --context main-ctx ps", trustedFolder);
    expect(v).toHaveProperty("escalate");
    expect(v).not.toHaveProperty("fenced");
  });
});

describe("strictest", () => {
  test("orders deny > fenced > escalation > allow and joins equal reasons", () => {
    expect(strictest({ allow: true }, { escalate: "a" })).toEqual({ escalate: "a" });
    expect(strictest({ escalate: "a" }, { escalate: "b", fenced: true })).toEqual({ escalate: "b", fenced: true });
    expect(strictest({ escalate: "b", fenced: true }, { deny: "d" })).toEqual({ deny: "d" });
    expect(strictest({ deny: "x" }, { deny: "y" })).toEqual({ deny: "x\n\ny" });
    expect(strictest({ escalate: "a" }, { escalate: "b" })).toEqual({ escalate: "a\n\nAlso: b" });
  });
  test("an ask_trusted hit never loosens a publication action, the project fence or the cause gate", () => {
    const trusted = make("enforce", [{ key: "prod-endpoint", origin: "builtin", matcher: { kind: "builtin", name: "prod-endpoint" }, effect: "ask_trusted" }]);
    setPolicy(trusted);
    const pub = sh("git push origin main && curl https://prod-1/x");
    expect(pub).toMatchObject({ fenced: true });
    const fence = sh("scp f prod-1:/x && cp f /home/other/x", folder, { projectFence: { root: "/home" } });
    expect("escalate" in fence).toBe(true);
    const plain = sh("curl https://prod-1/x");
    expect(plain).toHaveProperty("escalate");
    expect(plain).not.toHaveProperty("fenced");
    const gated = sh("curl https://prod-1/x", folder, { causeGate: { root: folder, allow: [], mode: "enforce", open: () => false } as never });
    expect(gated).toEqual(plain);
    const w = decide("Write", { file_path: join(folder, "a.ts"), content: "x" }, { ...ctx(), causeGate: { root: folder, allow: [], mode: "enforce", open: () => false } as never });
    expect("deny" in w).toBe(true);
  });
  test("the held-out deny wins over a policy ask", () => {
    setPolicy(make("enforce"));
    setHeldOutRoots([join(work, "held")]);
    try {
      expect(sh(`docker --context main-ctx ps ${join(work, "held", "x")}`)).toEqual({ deny: HELD_OUT_DENY });
    } finally {
      setHeldOutRoots([]);
    }
  });
});

describe("observe", () => {
  test("calls onMatch, leaves the verdict as today, rate-limits, and a throw changes nothing", () => {
    const seen: PolicyHit[] = [];
    let t = 0;
    setPolicy(make("observe"), (h) => seen.push(h), { observeEveryMs: 1000, now: () => t });
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true });
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.observeOnly).toBe(true);
    t = 1001;
    sh("docker --context main-ctx ps");
    expect(seen).toHaveLength(2);
    setPolicy(make("observe"), () => { throw new Error("boom"); });
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true });
  });
  test("an operator rule enforces in observe mode", () => {
    setPolicy(make("observe", [{ key: "op-1", origin: "operator", matcher: { kind: "program", value: "rsync" }, effect: "deny" }]));
    expect("deny" in sh("rsync -a x y")).toBe(true);
  });
});

describe("hook and canUseTool reach the same verdict (AC 5.4.14)", () => {
  const handlers = (esc: string[], answer: "allow" | "deny" = "deny", trust = false): RunHandlers =>
    ({ onEscalation: async (r: string) => (esc.push(r), answer), autoApprove: () => trust } as unknown as RunHandlers);
  const hook = async (f: string, command: string) => {
    const out = (await buildGovernorHook(f)({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: f } as never, "t", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
    return out.hookSpecificOutput?.permissionDecision;
  };
  test("both paths act on the same rule", async () => {
    setPolicy(make("enforce"));
    expect(await hook(folder, "docker --context main-ctx ps")).toBe("ask");
    expect(await hook(folder, "docker ps")).toBeUndefined();
    const esc: string[] = [];
    const can = buildCanUseTool(handlers(esc), folder, "neo");
    expect(await can("Bash", { command: "docker --context main-ctx ps" })).toMatchObject({ behavior: "deny" });
    expect(esc).toHaveLength(1);
    const d = await can("Bash", { command: "docker context use main-ctx" });
    expect(d).toMatchObject({ behavior: "deny" });
    expect(esc).toHaveLength(1); // a deny never escalates
  });
  test("a trusted project still asks for ask; a shell folder is auto-approved for ask_trusted", async () => {
    setPolicy(make("enforce"));
    const esc: string[] = [];
    await buildCanUseTool(handlers(esc, "deny", true), folder, "neo")("Bash", { command: "docker --context main-ctx ps" });
    expect(esc).toHaveLength(1);
    const esc2: string[] = [];
    const r = await buildCanUseTool(handlers(esc2, "deny", true), trustedFolder, "neo")("Bash", { command: "docker --context main-ctx ps" });
    expect(r).toMatchObject({ behavior: "allow" });
    expect(esc2).toHaveLength(0);
  });
  test("a loop that denies escalations denies the ask", async () => {
    setPolicy(make("enforce"));
    const esc: string[] = [];
    const r = await buildCanUseTool(handlers(esc, "deny"), folder, "neo")("Bash", { command: "docker --context main-ctx ps" });
    expect(r).toMatchObject({ behavior: "deny" });
  });
});
