// ADR-0123 (plan v2 B.3): the Hermes Agent race harness. A fake `docker` (a recorder) plays every docker call; no image
// is built or pulled and no model is called. Checked: the command lines, the key handling (by name, never on an argv,
// no fallback), the fence, the per-run cleanup (also after a timeout), the outcomes and the config.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMIT_LINE } from "../src/engine/claude-code-harness";
import { HERMES_DEFAULTS, readHermesCfg, readReplayCfg, type HermesCfg } from "../src/engine/efficiency-cfg";
import type { GoldenEntry } from "../src/engine/golden";
import {
  HERMES_HARNESS, HERMES_UID, KEY_ENV_IN_CONTAINER, agentArgs, apiModelId, fenceProblem, hermesBlocked, hermesHarness, hermesWeek,
  parseImageInspect, parseStreamResult, proxyArgs, runHermes, runNames, type Docker, type HermesRunDeps,
} from "../src/engine/hermes-harness";
import type { RunCommandResult } from "../src/engine/run-command";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const KEY = "sk-ant-test-key-never-on-argv";
const IMAGE_ID = `sha256:${"a".repeat(64)}`;
const INSPECT = JSON.stringify([{ Id: IMAGE_ID, Config: { Labels: { "neo.hermes.version": "0.23.2" } } }]);
const RESULT = (o: Record<string, unknown> = {}) => JSON.stringify({ type: "result", session_id: "s1", exit_code: 0, text: "done", tokens: { input: 150, output: 5, total: 155, cache_read: 40, cache_write: 10 }, ...o });
const ok = (stdout = ""): RunCommandResult => ({ exit: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 });

const cfg = (over: Partial<HermesCfg> = {}): HermesCfg => ({ ...readHermesCfg({ enabled: true, weekTokens: 1_000_000, models: { sonnet: "claude-sonnet-4-6" } }), ...over });

function entry(): GoldenEntry {
  return {
    cohort: "g", todoId: 5, label: "bug", project: "fx", folder: "/srv/live/fx", workKind: "bug", size: "standard", brief: "fix the sum function",
    baseSha: "b".repeat(40), headSha: "c".repeat(40), policyHash: "ph", verifyMode: "observe", orderIds: ["o1"], how: "run_commits",
    overlay: { key: "5-x", files: [], deleted: [], run: ["bun", "test"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
  };
}

interface Call { argv: string[]; env?: Record<string, string>; brief?: string }

/** A fake docker: records each call and answers by subcommand. `agent` answers the `docker run` of the agent. */
function world(o: { agent?: Partial<RunCommandResult>; inspect?: Partial<RunCommandResult>; over?: Partial<HermesRunDeps>; c?: Partial<HermesCfg> } = {}) {
  const clone = mkdtempSync(join(tmpdir(), "neo-hclone-"));
  cleanups.push(() => rmSync(clone, { recursive: true, force: true }));
  const calls: Call[] = [];
  const chowns: Array<[string, number, number]> = [];
  const docker: Docker = async (argv, opts) => {
    const call: Call = { argv, ...(opts.env ? { env: opts.env } : {}) };
    calls.push(call);
    const sub = argv[1];
    if (sub === "image") return { ...ok(INSPECT), ...o.inspect };
    if (sub === "run" && argv.includes("-d")) return ok("proxyid\n");
    if (sub === "run") {
      const out = argv[argv.indexOf("-v", argv.indexOf("-v") + 1) + 1]!.split(":")[0]!;
      call.brief = readFileSync(join(out, "brief.txt"), "utf8");
      return { ...ok(`{"type": "system", "subtype": "init"}\nsession_id: s1${RESULT()}\n`), ...o.agent };
    }
    return ok();
  };
  const deps: HermesRunDeps = {
    cfg: cfg(o.c), model: () => ({ model: "sonnet", effort: "high" }), apiKey: () => KEY, keyEnv: "NEO_CLAUDE_API_KEY",
    spentThisWeek: () => ({ tokens: 0, unknown: 0 }), denyAlso: () => ["/srv/heldout"], now: () => 0, docker, getuid: () => 0,
    chown: (p, u, g) => void chowns.push([p, u, g]), ...o.over,
  };
  return { clone, calls, chowns, deps, run: () => runHermes(entry(), { path: clone, fence: ["/srv/live/fx"] }, { runId: 7, batch: "g-1" }, deps) };
}

describe("config (replay.hermes)", () => {
  test("off by default, no model ids, a zero week cap, the image tag of the pinned build", () => {
    const h = readReplayCfg(undefined).hermes;
    expect(h.enabled).toBe(false);
    expect(h.weekTokens).toBe(0);
    expect(h.models).toEqual({});
    expect(h.image).toBe("neo-hermes-race:v0.23.2");
    expect(h.cron).toBe(HERMES_DEFAULTS.cron);
    expect(h.toolsets).toEqual(["terminal", "file", "code_execution", "todo", "delegation"]);
    expect(h.egressAllow).toEqual(["api.anthropic.com:443"]);
  });
  test("bad values fall back; bad toolset and host names are dropped", () => {
    const h = readHermesCfg({ weekTokens: -1, memoryMb: 0, toolsets: ["terminal", "rm -rf"], egressAllow: ["evil host:1", "API.anthropic.com:443"], models: { opus: "claude-opus-5-5", bad: "x y" } });
    expect(h.weekTokens).toBe(0);
    expect(h.memoryMb).toBe(4096);
    expect(h.toolsets).toEqual(["terminal"]);
    expect(h.egressAllow).toEqual(["api.anthropic.com:443"]);
    expect(h.models).toEqual({ opus: "claude-opus-5-5" });
  });
});

describe("model ids", () => {
  test("a full id passes (the [1m] suffix dropped); an alias needs replay.hermes.models", () => {
    expect(apiModelId("claude-opus-5-5[1m]", {})).toEqual({ id: "claude-opus-5-5" });
    expect(apiModelId("opus", { opus: "claude-opus-5-5" })).toEqual({ id: "claude-opus-5-5" });
    expect(apiModelId("sonnet", {})).toEqual({ error: expect.stringContaining("replay.hermes.models.sonnet") });
  });
});

describe("the fence", () => {
  test("a mount equal to, inside or holding a fenced root is refused", () => {
    expect(fenceProblem(["/r/clone", "/tmp/out"], ["/srv/live"])).toBeUndefined();
    expect(fenceProblem(["/srv/live"], ["/srv/live"])).toContain("meets");
    expect(fenceProblem(["/srv/live/sub"], ["/srv/live"])).toContain("meets");
    expect(fenceProblem(["/srv"], ["/srv/live/heldout"])).toContain("meets");
    expect(fenceProblem(["/srv/live2"], ["/srv/live"])).toBeUndefined();
  });
  test("a clone inside the held-out store is never started", async () => {
    const w = world();
    w.deps.denyAlso = () => [w.clone];
    const o = await w.run();
    expect(o).toEqual({ state: "failed", detail: expect.stringContaining("not started: the mount") });
    expect(w.calls.some((c) => c.argv[1] === "run")).toBe(false);
  });
});

describe("command lines", () => {
  const names = runNames(7, "abcd1234");
  test("names are per run", () => {
    expect(names).toEqual({ network: "neo-hermes-r7-abcd1234-net", proxy: "neo-hermes-r7-abcd1234-proxy", agent: "neo-hermes-r7-abcd1234-agent" });
    expect(runNames(7).agent).not.toBe(runNames(7).agent);
  });
  test("the agent: internal network, UID 10000, no caps, read-only, caps on memory and pids, two mounts, the key by name", () => {
    const a = agentArgs(cfg(), { image: IMAGE_ID, names, clone: "/r/clone", out: "/tmp/out", model: "claude-sonnet-4-6", effort: "high" });
    const s = a.join(" ");
    expect(a.slice(0, 3)).toEqual(["docker", "run", "--rm"]);
    for (const part of ["--network neo-hermes-r7-abcd1234-net", `--user ${HERMES_UID}:${HERMES_UID}`, "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pull never", "--memory 4096m", "--memory-swap 4096m", "--pids-limit 512", "--cpus 2", "-v /r/clone:/work", "-v /tmp/out:/out", "-w /work", "--tmpfs /opt/data:", "NO_PROXY=localhost,127.0.0.1,::1"]) expect(s).toContain(part);
    expect(a.filter((x) => x === "-v").length).toBe(2);
    expect(s).not.toMatch(/docker\.sock|\.hermes|\.claude/);
    expect(a[a.indexOf(KEY_ENV_IN_CONTAINER) - 1]).toBe("-e");
    expect(a.some((x) => x.startsWith(`${KEY_ENV_IN_CONTAINER}=`))).toBe(false);
    expect(s).toContain("HTTPS_PROXY=http://neo-hermes-r7-abcd1234-proxy:3128");
    const hermes = a.slice(a.indexOf(IMAGE_ID) + 1);
    expect(hermes).toEqual([
      "/opt/hermes/.venv/bin/hermes", "chat", "--oneshot", "--query-file", "/out/brief.txt", "--format", "stream-json",
      "--provider", "anthropic", "--model", "claude-sonnet-4-6", "--reasoning", "high",
      "-t", "terminal,file,code_execution,todo,delegation", "--yolo", "--ignore-user-config", "--source", "tool",
    ]);
    expect(s).not.toMatch(/--api-key|--base-url/);
  });
  test("the proxy: on the bridge, allow list from config, the same hardening", () => {
    const p = proxyArgs(cfg(), IMAGE_ID, names).join(" ");
    expect(p).toContain("run -d --rm --name neo-hermes-r7-abcd1234-proxy --network bridge");
    expect(p).toContain("NEO_EGRESS_ALLOW=api.anthropic.com:443");
    expect(p).toContain("--cap-drop ALL");
    expect(p).toContain(`${IMAGE_ID} python3 /opt/neo/egress-proxy.py`);
  });
  test("the harness key: hermes-<version>; a new image, model or bound is a new cfg hash", () => {
    const models = { standard: { model: "sonnet" } };
    const h = hermesHarness("0.23.2", IMAGE_ID, cfg(), models);
    expect(h.sha).toBe("hermes-0_23_2");
    expect(hermesHarness("0.23.2", IMAGE_ID, cfg(), models)).toEqual(h);
    expect(hermesHarness("0.23.2", `sha256:${"b".repeat(64)}`, cfg(), models).cfgHash).not.toBe(h.cfgHash);
    expect(hermesHarness("0.23.2", IMAGE_ID, cfg(), { standard: { model: "opus" } }).cfgHash).not.toBe(h.cfgHash);
    expect(hermesHarness("0.23.2", IMAGE_ID, cfg({ timeoutMinutes: 30 }), models).cfgHash).not.toBe(h.cfgHash);
  });
});

describe("parsing", () => {
  test("the stream-json result (after a session_id prefix on the same line)", () => {
    expect(parseStreamResult(`{"type": "text", "text": "x"}\nsession_id: s${RESULT()}\n`)).toEqual({ exitCode: 0, text: "done", tokens: 155 });
    expect(parseStreamResult(RESULT({ exit_code: 1, error: "401", tokens: { total: 0 } }))).toEqual({ exitCode: 1, text: "done", tokens: 0, error: "401" });
    expect(parseStreamResult("no json")).toBeUndefined();
  });
  test("the image inspect needs an id and the version label", () => {
    expect(parseImageInspect(INSPECT)).toEqual({ id: IMAGE_ID, version: "0.23.2" });
    expect(parseImageInspect(JSON.stringify([{ Id: IMAGE_ID, Config: { Labels: {} } }]))).toEqual({ error: expect.stringContaining("label") });
  });
  test("week spend counts only hermes runs since the cut; a finished run with no tokens is unknown spend", () => {
    expect(hermesWeek([
      { harnessSha: "hermes-0_23_2", state: "unavailable", startedAt: 10, tokens: 5 }, { harnessSha: "hermes-0_23_2", startedAt: 1, tokens: 7 },
      { harnessSha: "cc-2_1_3", startedAt: 10, tokens: 9 }, { harnessSha: "abc", startedAt: 10, tokens: 9 },
      { harnessSha: "hermes-0_23_2", state: "unavailable", startedAt: 10 }, { harnessSha: "hermes-0_23_2", state: "failed", startedAt: 10 },
    ], 5)).toEqual({ tokens: 5, unknown: 1 });
  });
});

describe("a run", () => {
  test("no key = not started, unavailable, no docker call, no subscription fallback", async () => {
    const w = world({ over: { apiKey: () => undefined } });
    const o = await w.run();
    expect(o).toEqual({ state: "failed", detail: expect.stringContaining("not started: unavailable: NEO_CLAUDE_API_KEY is not set") });
    expect(w.calls).toEqual([]);
  });
  test("off, a zero cap or a spent cap = not started", async () => {
    expect((await world({ c: { enabled: false } }).run()).detail).toContain("replay.hermes is off");
    expect((await world({ c: { weekTokens: 0 } }).run()).detail).toContain("week cap is 0");
    expect((await world({ over: { spentThisWeek: () => ({ tokens: 1_000_000, unknown: 0 }) } }).run()).detail).toContain("week cap is spent");
    expect((await world({ over: { spentThisWeek: () => ({ tokens: 0, unknown: 1 }) } }).run()).detail).toContain("timed out with unknown spend");
    expect(hermesBlocked(cfg(), true, "K", { tokens: 0, unknown: 0 })).toBeUndefined();
  });
  test("an alias with no model id or an unbuilt image = not started", async () => {
    expect((await world({ over: { model: () => ({ model: "opus" }) } }).run()).detail).toContain("replay.hermes.models.opus");
    expect((await world({ inspect: { exit: 1, stdout: "" } }).run()).detail).toContain("docker build -t neo-hermes-race:v0.23.2 tools/replay/hermes");
  });
  test("a finished run: network, proxy, connect, agent with the key in env only, then everything removed and the clone handed back", async () => {
    const w = world();
    const o = await w.run();
    expect(o).toEqual({ state: "done", tokens: 155, interventions: 0, minutes: 0, detail: expect.stringContaining("golden grade decides") });
    const subs = w.calls.map((c) => c.argv.slice(1, 3).join(" "));
    expect(subs).toEqual(["image inspect", "network create", "run -d", "network connect", "run --rm", "rm -f", "network rm"]);
    expect(w.calls[5]!.argv).toContain("-v"); // anonymous volumes go with the containers
    const agent = w.calls[4]!;
    expect(agent.env).toEqual({ [KEY_ENV_IN_CONTAINER]: KEY });
    expect(agent.brief).toBe(`fix the sum function\n\n${COMMIT_LINE}`);
    for (const c of w.calls) expect(c.argv.join(" ")).not.toContain(KEY);
    for (const c of w.calls.filter((x) => x !== agent)) expect(c.env).toBeUndefined();
    expect(w.calls[1]!.argv).toContain("--internal");
    const names = w.calls[5]!.argv.slice(4);
    expect(names).toEqual([agent.argv[agent.argv.indexOf("--name") + 1], w.calls[2]!.argv[w.calls[2]!.argv.indexOf("--name") + 1]]);
    // Handed to UID 10000 for the run, then back to the owner.
    expect(w.chowns[0]).toEqual([w.clone, HERMES_UID, HERMES_UID]);
    expect(w.chowns.at(-1)![0]).toBe(w.clone);
    expect(w.chowns.at(-1)![1]).toBe(process.getuid!());
    const out = agent.argv[agent.argv.indexOf(`${w.clone}:/work`) + 2]!.split(":")[0]!;
    expect(existsSync(out)).toBe(false);
  });
  test("a timeout is graded and the containers are still removed", async () => {
    const w = world({ agent: { exit: null, timedOut: true, stdout: "" } });
    const o = await w.run();
    expect(o.state).toBe("done");
    expect(o.detail).toContain("timed out");
    expect(w.calls.map((c) => c.argv[1])).toContain("rm");
    expect(w.calls.at(-1)!.argv.slice(1, 3)).toEqual(["network", "rm"]);
  });
  test("an error with no spend (a refused key) is failed, never graded; a proxy that does not start still cleans up", async () => {
    const w = world({ agent: { exit: 1, stdout: RESULT({ exit_code: 1, error: "authentication_error", tokens: { total: 0 } }) } });
    expect(await w.run()).toEqual({ state: "failed", detail: expect.stringContaining("Hermes refused: authentication_error") });
    const w2 = world();
    const real = w2.deps.docker!;
    w2.deps.docker = async (argv, opts) => (argv[1] === "run" && argv.includes("-d") ? { ...ok(), exit: 125, stderr: "no such image" } : real(argv, opts));
    expect((await w2.run()).detail).toContain("the egress proxy did not start");
    expect(w2.calls.at(-1)!.argv.slice(1, 3)).toEqual(["network", "rm"]);
  });
  test("a non-root engine that is not UID 10000 is refused (the clone cannot be handed over)", async () => {
    const w = world({ over: { getuid: () => 1234 } });
    expect((await w.run()).detail).toContain("UID 1234");
  });
  test("the reserved name", () => expect(HERMES_HARNESS).toBe("hermes"));
});

describe("the image files", () => {
  const dir = join(import.meta.dir, "..", "tools", "replay", "hermes");
  test("the Dockerfile pins the base by digest and labels the version", () => {
    const d = readFileSync(join(dir, "Dockerfile"), "utf8");
    expect(d).toMatch(/^FROM nousresearch\/hermes-agent:v0\.23\.2@sha256:[0-9a-f]{64}$/m);
    expect(d).toContain('neo.hermes.version="0.23.2"');
    expect(d).toMatch(/^USER 10000:10000$/m);
    // Every stage is pinned by digest (the base and the Bun stage).
    const froms = d.match(/^FROM .*$/gm)!;
    expect(froms.length).toBe(2);
    for (const f of froms) expect(f).toMatch(/@sha256:[0-9a-f]{64}( AS \w+)?$/);
  });
  test("the egress proxy refuses anything but CONNECT to the allow list", () => {
    mkdirSync(tmpdir(), { recursive: true });
    const p = readFileSync(join(dir, "egress-proxy.py"), "utf8");
    expect(p).toContain('parts[0] == "CONNECT"');
    expect(p).toContain("if target not in ALLOW");
  });
});
