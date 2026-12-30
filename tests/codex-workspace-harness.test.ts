import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseVerifyArgs, profileToml, verificationScript } from "../tools/verify-codex-workspace";

test("native smoke options keep read-only and network intent independent", () => {
  expect(parseVerifyArgs([])).toEqual({ readOnly: false, network: "public" });
  expect(parseVerifyArgs(["--read-only", "--network=disabled"])).toEqual({ readOnly: true, network: "disabled" });
  const probes = ["--dns-host=example.com", "--https-url=https://example.com/", "--git-url=https://github.com/mahdi-awadi/neo.git"];
  expect(parseVerifyArgs(["--read-only", ...probes])).toMatchObject({ readOnly: true, network: "public", dnsHost: "example.com" });
  for (const args of [["--network=bogus"], [probes[0]], ["--network=disabled", ...probes], ["--https-url=https://secret@example.com/"], ["--dns-host=example.com;exit 0"], ["--read-only", "--docker-socket=/run/docker.sock"]]) {
    expect(() => parseVerifyArgs(args)).toThrow();
  }
});

test("native profile TOML retains false policy, full methods and literal wildcard domain keys", () => {
  const parsed = Bun.TOML.parse(profileToml({
    default_permissions: "neo-project", features: { network_proxy: true },
    "permissions.neo-project.extends": ":read-only",
    "permissions.neo-project.network.enabled": true,
    "permissions.neo-project.network.mode": "full",
    "permissions.neo-project.network.allow_local_binding": false,
    'permissions.neo-project.network.domains."*"': "allow",
  })) as any;
  expect(parsed.permissions["neo-project"]).toEqual({ extends: ":read-only", filesystem: {}, network: { enabled: true, mode: "full", allow_local_binding: false, domains: { "*": "allow" }, unix_sockets: {} } });
  const denied = Bun.TOML.parse(profileToml({ default_permissions: "neo-project", features: { network_proxy: true }, "permissions.neo-project.extends": ":read-only", "permissions.neo-project.network.enabled": false })) as any;
  expect(denied.permissions["neo-project"].network.enabled).toBe(false);
});

test("read-only smoke rejects an executor that actually allows workspace writes", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-native-smoke-test-"));
  const git = (args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git(["init"]);
    git(["config", "user.name", "Neo test"]);
    git(["config", "user.email", "neo-test@example.invalid"]);
    writeFileSync(join(root, "seed"), "seed\n");
    git(["add", "seed"]);
    git(["commit", "-m", "seed"]);
    const head = git(["rev-parse", "HEAD"]);
    const path = join(root, "verify.sh");
    writeFileSync(path, verificationScript({ readOnly: true, network: "public" }, root, false));
    // This deliberately unsandboxed disposable fixture can write. The smoke must reject it.
    const result = spawnSync("/bin/sh", [path], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("read-only profile allowed a workspace write");
    expect(readFileSync(join(root, "readonly-write-must-fail"), "utf8")).toBe("forbidden");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("public native negatives require successful host preflights and explicit denials", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const probes = harness.boundaryProbes({ tcpPort: 12345, unixPath: "/tmp/owned fixture.sock", pid: 12346 });
  expect(probes.map((probe) => probe.name)).toEqual(["private/local TCP", "Unix socket", "host-process signal"]);
  const calls: string[] = [];
  await expect(harness.verifyBoundaryProbes(probes, async (probe, sandbox) => {
    calls.push(`${sandbox ? "sandbox" : "host"}:${probe.name}`);
    return { status: sandbox ? 13 : 0, stdout: sandbox ? "NEO_BOUNDARY_DENIED\n" : "NEO_BOUNDARY_READY\n", stderr: "" };
  })).resolves.toBeUndefined();
  expect(calls.slice(0, 3)).toEqual(probes.map((probe) => `host:${probe.name}`));
  let sandboxCalls = 0;
  await expect(harness.verifyBoundaryProbes(probes, async (_probe, sandbox) => {
    if (sandbox) sandboxCalls++;
    return { status: 77, stdout: "NEO_BOUNDARY_UNAVAILABLE\n", stderr: "" };
  })).rejects.toBeInstanceOf(harness.HarnessUnavailable);
  expect(sandboxCalls).toBe(0);
  await expect(harness.verifyBoundaryProbes(probes, async (_probe, sandbox) => ({
    status: 0, stdout: "NEO_BOUNDARY_READY\n", stderr: "",
  }))).rejects.toThrow("permitted");
  for (const result of [
    { status: 1, stdout: "", stderr: "command not found" },
    { status: 77, stdout: "NEO_BOUNDARY_UNAVAILABLE\n", stderr: "" },
    { status: null, stdout: "", stderr: "", signal: "SIGTERM" },
    { status: 13, stdout: "", stderr: "permission denied" },
  ]) {
    await expect(harness.verifyBoundaryProbes(probes, async (_probe, sandbox) => sandbox ? result : ({ status: 0, stdout: "NEO_BOUNDARY_READY\n", stderr: "" }))).rejects.toBeInstanceOf(harness.HarnessUnavailable);
  }
});

test("boundary commands use the installed runtime and never accept an absent target as a host baseline", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const probes = harness.boundaryProbes({ tcpPort: 1, unixPath: "/tmp/neo-no-such-parent-boundary/socket", pid: 2147483647 });
  for (const probe of probes) {
    expect(probe.args[0]).toBe(process.execPath);
    expect(probe.args[1]).toBe("--no-env-file");
  }
  // An absent PID is a possible sandbox namespace denial, but can never pass the host preflight.
  const signal = probes[2]!;
  const result = spawnSync(signal.args[0]!, signal.args.slice(1), { encoding: "utf8", timeout: 5000 });
  expect(result.status).toBe(13);
  expect(result.stdout.trim()).toBe("NEO_BOUNDARY_DENIED");
  await expect(harness.verifyBoundaryProbes([signal], async () => result)).rejects.toBeInstanceOf(harness.HarnessUnavailable);
});

test("fixture startup failure is unavailable and awaits cleanup without running sandbox checks", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const root = mkdtempSync(join(tmpdir(), "neo-boundary-cleanup-"));
  let called = false;
  try {
    await expect(harness.withBoundaryFixtures(join(root, "missing-parent"), async () => { called = true; })).rejects.toBeInstanceOf(harness.HarnessUnavailable);
    expect(called).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a target disappearing after a sandbox denial cannot pass", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const probes = harness.boundaryProbes({ tcpPort: 12345, unixPath: "/tmp/owned.sock", pid: 12346 });
  let denied = false;
  await expect(harness.verifyBoundaryProbes(probes, async (_probe, sandbox) => {
    if (sandbox) { denied = true; return { status: 13, stdout: "NEO_BOUNDARY_DENIED", stderr: "" }; }
    return { status: denied ? 13 : 0, stdout: denied ? "NEO_BOUNDARY_DENIED" : "NEO_BOUNDARY_READY", stderr: "" };
  })).rejects.toBeInstanceOf(harness.HarnessUnavailable);
});

test("the standalone CLI fixture encodes dotted paths and never grants Docker in restricted modes", async () => {
  const { diagnosticProfile } = await import("../tools/verify-codex-workspace");
  const dockerSocket = "/run/docker.sock";
  const dirs = ["/repo/.git", "/repo/.git/worktrees/my.task"];
  const parse = (options: Parameters<typeof diagnosticProfile>[1]) => {
    const config = diagnosticProfile(dirs, options);
    return (Bun.TOML.parse(profileToml(config)) as any).permissions["neo-project"];
  };
  const full = parse({ readOnly: false, network: "public", dockerSocket });
  expect(full.filesystem).toEqual({ [dirs[0]!]: "write", [dirs[1]!]: "write" });
  expect(full.network.unix_sockets).toEqual({ [dockerSocket]: "allow" });
  for (const options of [{ readOnly: true, network: "public" }, { readOnly: false, network: "disabled" }] as const) {
    expect(() => parse({ ...options, dockerSocket })).toThrow("Docker diagnostics");
    const scoped = parse(options);
    expect(scoped.network.unix_sockets).toEqual({});
    if (options.readOnly) expect(scoped.filesystem).toEqual({});
    else expect(scoped.network.enabled).toBe(false);
  }
});

test("actual generated profile controls managed boundary orchestration", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  for (const readOnly of [false, true]) {
    const options = { readOnly, network: "public" as const };
    const config = harness.diagnosticProfile([], options);
    const calls: string[] = [];
    const message = await harness.verifyProfileBoundaries(options, config, {
      fixtures: async (use) => use(harness.boundaryProbes({ tcpPort: 12345, unixPath: "/tmp/owned.sock", pid: 12346 })),
      run: async (probe, sandbox) => { calls.push(`${sandbox}:${probe.name}`); return { status: sandbox ? 13 : 0, stdout: sandbox ? "NEO_BOUNDARY_DENIED" : "NEO_BOUNDARY_READY", stderr: "" }; },
    });
    expect(calls.filter((call) => call.startsWith("true:")).length).toBe(3);
    expect(calls.filter((call) => call.startsWith("false:")).length).toBe(6);
    expect(message).toContain("PASS");
    await expect(harness.verifyProfileBoundaries(options, config, {
      fixtures: async () => { throw new harness.HarnessUnavailable("listener unavailable"); },
      run: async () => { throw new Error("must not run"); },
    })).rejects.toBeInstanceOf(harness.HarnessUnavailable);
    await expect(harness.verifyProfileBoundaries(options, config, {
      fixtures: async (use) => use(harness.boundaryProbes({ tcpPort: 12345, unixPath: "/tmp/owned.sock", pid: 12346 })),
      run: async () => ({ status: 77, stdout: "NEO_BOUNDARY_UNAVAILABLE", stderr: "" }),
    })).rejects.toBeInstanceOf(harness.HarnessUnavailable);
    const unavailable = { ...config, features: { network_proxy: false } };
    await expect(harness.verifyProfileBoundaries(options, unavailable, { fixtures: async () => { throw new Error("must not start"); }, run: async () => { throw new Error("must not run"); } })).rejects.toThrow("proxy");
  }
  for (const network of ["public", "disabled"] as const) {
    const dockerSocket = network === "public" ? "/disposable/docker.sock" : undefined;
    const options = { readOnly: false, network, dockerSocket: dockerSocket ? "/alias/docker.sock" : undefined };
    const config = harness.diagnosticProfile([], { ...options, dockerSocket });
    const message = await harness.verifyProfileBoundaries(options, config, { fixtures: async () => { throw new Error("must not start"); }, run: async () => { throw new Error("must not run"); } });
    expect(message).not.toContain("PASS");
    expect(message).toContain(network === "public" ? "privileged direct" : "disabled");
  }
});

test("network probe budgets honor the validated knob and compound execution", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const budgets = harness.verificationBudgets("45");
  expect(budgets.probeMs).toBe(45_000);
  expect(budgets.scriptMs).toBeGreaterThanOrEqual(2 * budgets.probeMs);
  for (const invalid of ["0", "-1", "NaN", "1.5", "999999999999999999"]) expect(() => harness.verificationBudgets(invalid)).toThrow();
  const script = verificationScript({ readOnly: false, network: "public", dnsHost: "example.com", httpsUrl: "https://example.com/", gitUrl: "https://example.com/repo.git" }, "/fixture", false, budgets);
  expect(script).toContain("--max-time 45");
  expect(script).toContain("http.lowSpeedTime=45");
});

test("command timeout kills only its owned process group including descendants", async () => {
  const harness = await import("../tools/verify-codex-workspace");
  const root = mkdtempSync(join(tmpdir(), "neo-owned-command-"));
  const heartbeat = join(root, "heartbeat");
  try {
    const source = `const {spawn}=require('node:child_process'); spawn(process.execPath, ['--no-env-file', '-e', 'const fs=require("node:fs");setInterval(()=>fs.appendFileSync(process.argv[1],"x"),20)', process.argv[1]], {stdio:['ignore',1,2]}); setInterval(()=>{},1000);`;
    const result = await harness.runCommand(process.execPath, ["--no-env-file", "-e", source, heartbeat], process.env, 500);
    expect(result.error?.message).toContain("timed out");
    const before = readFileSync(heartbeat, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readFileSync(heartbeat, "utf8")).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
