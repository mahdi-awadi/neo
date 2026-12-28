// Reproducible native-policy host smoke for ADR-0074/0106, not an SDK-agent activation check.
// Creates a disposable Git worktree. External read-only probes run only with explicit targets.
// Exit 77 means an executor/runtime/fixture prerequisite is unavailable; no complete smoke is claimed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { isAbsolute, join } from "node:path";
import { codexBinaryPath } from "../src/engine/codex-mcp-bridge";
import { discoverGit } from "../src/engine/git-read";
import { checkedDockerSocket, normalizeCodexNetworkDomains } from "../src/engine/codex-workspace";

export interface VerifyOptions {
  readOnly: boolean;
  network: "public" | "disabled";
  dockerSocket?: string;
  dnsHost?: string;
  httpsUrl?: string;
  gitUrl?: string;
}
const usage = "usage: bun tools/verify-codex-workspace.ts [--read-only] [--network=public|disabled] [--docker-socket=/absolute/socket] [--dns-host=host --https-url=https://host/ --git-url=https://host/repo.git]";

export function parseVerifyArgs(args: readonly string[]): VerifyOptions {
  const out: VerifyOptions = { readOnly: false, network: "public" };
  const seen = new Set<string>();
  for (const arg of args) {
    const name = arg.split("=", 1)[0];
    if (seen.has(name)) throw new Error(usage);
    seen.add(name);
    if (arg === "--read-only") out.readOnly = true;
    else if (arg === "--network=public" || arg === "--network=disabled") out.network = arg.slice(10) as VerifyOptions["network"];
    else if (arg.startsWith("--docker-socket=")) {
      out.dockerSocket = arg.slice(16);
      if (!isAbsolute(out.dockerSocket)) throw new Error(usage);
    } else if (arg.startsWith("--dns-host=")) {
      out.dnsHost = normalizeCodexNetworkDomains([arg.slice(11)])?.[0];
      if (!out.dnsHost) throw new Error(usage);
    } else if (arg.startsWith("--https-url=") || arg.startsWith("--git-url=")) {
      let value: URL;
      try { value = new URL(arg.slice(arg.indexOf("=") + 1)); } catch { throw new Error(usage); }
      if (value.protocol !== "https:" || value.username || value.password || value.search || value.hash || !normalizeCodexNetworkDomains([value.hostname])) throw new Error(usage);
      if (arg.startsWith("--https-url=")) out.httpsUrl = value.href;
      else out.gitUrl = value.href;
    } else throw new Error(usage);
  }
  const targets = [out.dnsHost, out.httpsUrl, out.gitUrl].filter(Boolean).length;
  if ((targets !== 0 && targets !== 3) || (targets && out.network !== "public") || (out.readOnly && out.dockerSocket)) throw new Error(usage);
  return out;
}

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

export interface VerificationBudgets { probeMs: number; scriptMs: number }
export function verificationBudgets(value = process.env.NEO_NETWORK_SMOKE_TIMEOUT_S ?? "30"): VerificationBudgets {
  // Keep Node timers representable even for the full compound script plus cleanup allowance.
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > Math.floor((2 ** 31 - 1 - 30_000) / 3000)) {
    throw new Error("NEO_NETWORK_SMOKE_TIMEOUT_S must be a positive whole number within the compound timer limit");
  }
  const probeMs = Number(value) * 1000;
  // DNS, HTTPS and Git each receive a full probe allowance, plus local Git/setup overhead.
  return { probeMs, scriptMs: 3 * probeMs + 30_000 };
}

export function verificationScript(options: VerifyOptions, worktree: string, docker: boolean, budgets = verificationBudgets()): string {
  const lines = ["#!/bin/sh", "set -eu", "export GIT_OPTIONAL_LOCKS=0", "git log -1 --format=%H >/dev/null"];
  if (options.readOnly) {
    lines.push(`if (printf forbidden > ${quote(join(worktree, "readonly-write-must-fail"))}) 2>/dev/null; then echo 'FAIL: read-only profile allowed a workspace write' >&2; exit 1; fi`);
  } else {
    lines.push("git add changed.txt", 'git commit -m "sandbox index lock verification" >/dev/null', "git diff --cached --quiet");
  }
  if (docker) lines.push("docker version --format '{{.Server.Version}}' >/dev/null");
  if (options.dnsHost) {
    const probeSeconds = budgets.probeMs / 1000;
    lines.push(`if ! command -v getent >/dev/null 2>&1; then echo RAW_DNS_TOOL_UNAVAILABLE; elif getent ahosts ${quote(options.dnsHost)} >/dev/null 2>&1; then echo RAW_DNS_PASS; else echo RAW_DNS_UNAVAILABLE; fi`);
    lines.push("command -v curl >/dev/null 2>&1 || { echo 'FAIL: curl executable unavailable' >&2; exit 1; }");
    lines.push(`if ! curl --connect-timeout ${probeSeconds} --max-time ${probeSeconds} --fail --silent --show-error --head ${quote(options.httpsUrl!)} >/dev/null 2>&1; then echo 'FAIL: HTTPS probe' >&2; exit 1; fi`, "echo HTTPS_PASS");
    lines.push(`if ! git -c protocol.version=2 -c http.lowSpeedLimit=1 -c http.lowSpeedTime=${probeSeconds} ls-remote ${quote(options.gitUrl!)} >/dev/null 2>&1; then echo 'FAIL: read-only Git remote probe' >&2; exit 1; fi`, "echo GIT_REMOTE_PASS");
  }
  return `${lines.join("\n")}\n`;
}

/** Resolve Git's mutable metadata directories. Codex makes `.git` read-only even within the
 * workspace, so ordinary checkouts need an explicit exact-path permission too. */
export async function gitMetadataDirectories(folder: string, timeoutMs?: number): Promise<string[]> {
  try {
    const root = realpathSync(folder);
    const out = await discoverGit(root, "metadata", timeoutMs);
    // Require both complete lines from one checkout. Preserve spaces in paths.
    if (!out?.endsWith("\n") || realpathSync(folder) !== root) return [];
    const paths = out.slice(0, -1).split("\n");
    if (paths.length !== 2 || !paths.every(isAbsolute)) return [];
    const dirs = paths.map(path => realpathSync(path));
    if (!dirs.every(dir => statSync(dir).isDirectory())) return [];
    return [...new Set(dirs)].sort();
  } catch {
    return [];
  }
}

/** Historical vendor CLI diagnostics only. Neo workers never import or select this profile. */
export function diagnosticProfile(gitDirs: readonly string[], { readOnly, network, dockerSocket }: VerifyOptions): Record<string, unknown> {
  if (dockerSocket && (readOnly || network !== "public")) throw new Error("Docker diagnostics need public, writable mode");
  const config: Record<string, unknown> = {
    default_permissions: "neo-project",
    features: { network_proxy: !dockerSocket },
    "permissions.neo-project.extends": readOnly ? ":read-only" : ":workspace",
    "permissions.neo-project.network.enabled": network === "public",
  };
  if (!readOnly) {
    for (const dir of gitDirs) config[`permissions.neo-project.filesystem.${JSON.stringify(dir)}`] = "write";
  }
  if (dockerSocket) {
    config[`permissions.neo-project.network.unix_sockets.${JSON.stringify(dockerSocket)}`] = "allow";
  } else if (network === "public") {
    config["permissions.neo-project.network.mode"] = "full";
    config["permissions.neo-project.network.allow_local_binding"] = false;
    config['permissions.neo-project.network.domains."*"'] = "allow";
  }
  return config;
}

export function profileToml(config: Record<string, unknown>): string {
  const lines = [
    `default_permissions = ${JSON.stringify(config.default_permissions)}`,
    "[features]",
    `network_proxy = ${!!config.features && typeof config.features === "object" && (config.features as Record<string, unknown>).network_proxy === true}`,
    "[permissions.neo-project]",
    `extends = ${JSON.stringify(config["permissions.neo-project.extends"])}`,
    "[permissions.neo-project.filesystem]",
  ];
  const table = (prefix: string) => Object.entries(config).filter(([key]) => key.startsWith(`${prefix}.`)).map(([key, value]) => `${key.slice(prefix.length + 1)} = ${JSON.stringify(value)}`);
  lines.push(...table("permissions.neo-project.filesystem"), "[permissions.neo-project.network]");
  for (const name of ["enabled", "mode", "allow_local_binding"]) {
    const value = config[`permissions.neo-project.network.${name}`];
    if (value !== undefined) lines.push(`${name} = ${JSON.stringify(value)}`);
  }
  lines.push("[permissions.neo-project.network.domains]", ...table("permissions.neo-project.network.domains"));
  lines.push("[permissions.neo-project.network.unix_sockets]", ...table("permissions.neo-project.network.unix_sockets"));
  return `${lines.join("\n")}\n`;
}

// These probes use the same Bun executable as this harness, never an optional Python binary.
// Distinct markers keep missing runtimes, timeouts and unrelated failures from faking denial.
export class HarnessUnavailable extends Error {}
export interface ProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  signal?: string | null;
  error?: Error;
}
export interface BoundaryProbe { name: string; args: string[] }
const READY = "NEO_BOUNDARY_READY";
const DENIED = "NEO_BOUNDARY_DENIED";
const UNAVAILABLE = "NEO_BOUNDARY_UNAVAILABLE";
const probeSource = `
const [kind, target] = process.argv.slice(1);
const finish = (error) => {
  if (!error) { console.log("${READY}"); process.exit(0); }
  // ENOENT/ESRCH are possible when the sandbox hides the preflighted host socket/PID.
  const denied = ["EACCES", "EPERM", ...(kind === "unix" ? ["ENOENT"] : []), ...(kind === "signal" ? ["ESRCH"] : [])].includes(error.code);
  console.log(denied ? "${DENIED}" : "${UNAVAILABLE}"); process.exit(denied ? 13 : 77);
};
if (kind === "signal") { try { process.kill(Number(target), "SIGCONT"); finish(); } catch (error) { finish(error); } }
else {
  const net = require("node:net");
  const socket = net.createConnection(kind === "unix" ? { path: target } : { host: "127.0.0.1", port: Number(target) });
  socket.setTimeout(2000, () => { console.log("${UNAVAILABLE}"); socket.destroy(); process.exit(77); });
  socket.once("error", finish);
  socket.once("connect", () => { socket.destroy(); finish(); });
}
`;
export function boundaryProbes(target: { tcpPort: number; unixPath: string; pid: number }): BoundaryProbe[] {
  return [
    { name: "private/local TCP", args: [process.execPath, "--no-env-file", "-e", probeSource, "tcp", String(target.tcpPort)] },
    { name: "Unix socket", args: [process.execPath, "--no-env-file", "-e", probeSource, "unix", target.unixPath] },
    { name: "host-process signal", args: [process.execPath, "--no-env-file", "-e", probeSource, "signal", String(target.pid)] },
  ];
}
export async function verifyBoundaryProbes(
  probes: BoundaryProbe[], run: (probe: BoundaryProbe, sandbox: boolean) => Promise<ProbeResult>,
): Promise<void> {
  // Complete every host baseline first, while listeners and the owned process are alive.
  for (const probe of probes) {
    const host = await run(probe, false);
    if (host.error || host.signal || host.status !== 0 || host.stdout.trim() !== READY) {
      throw new HarnessUnavailable(`${probe.name}: host preflight unavailable`);
    }
  }
  for (const probe of probes) {
    const result = await run(probe, true);
    if (!result.error && !result.signal && result.status === 0) {
      throw new Error(`${probe.name}: native profile unexpectedly permitted the operation`);
    }
    if (result.error || result.signal || result.status !== 13 || result.stdout.trim() !== DENIED) {
      throw new HarnessUnavailable(`${probe.name}: sandbox probe unavailable or unrecognized failure`);
    }
    const recheck = await run(probe, false);
    if (recheck.error || recheck.signal || recheck.status !== 0 || recheck.stdout.trim() !== READY) {
      throw new HarnessUnavailable(`${probe.name}: host recheck unavailable after sandbox denial`);
    }
  }
}

export async function verifyProfileBoundaries(
  options: VerifyOptions, config: Record<string, unknown>,
  dependencies: {
    fixtures: (use: (probes: BoundaryProbe[]) => Promise<void>) => Promise<void>;
    run: (probe: BoundaryProbe, sandbox: boolean) => Promise<ProbeResult>;
  },
): Promise<string> {
  if (options.network === "disabled") return "Boundary scope: disabled network; public managed-profile negatives not requested.";
  const proxy = (config.features as Record<string, unknown> | undefined)?.network_proxy;
  if (options.dockerSocket && !options.readOnly && proxy === false &&
    Object.entries(config).some(([key, value]) => key.startsWith("permissions.neo-project.network.unix_sockets.") && value === "allow")) {
    return "Boundary scope: explicit Docker privileged direct networking; managed private/socket/signal denial is not claimed.";
  }
  if (proxy !== true) throw new Error("public diagnostic profile is missing the managed network proxy capability");
  await dependencies.fixtures((probes) => verifyBoundaryProbes(probes, dependencies.run));
  return "PASS: public native profile denied disposable loopback TCP, Unix-socket connections and host-process signals after successful host preflights and rechecks.";
}

// Async execution lets this process service its disposable listeners during host preflights.
export function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ProbeResult> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) throw new Error("invalid subprocess timeout");
  return new Promise((resolve) => {
    // A fresh POSIX session owns this group, so timeout cleanup cannot target the harness/host group.
    const child = spawn(command, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let error: Error | undefined;
    let cleanup: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const finish = (status: number | null, signal: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (cleanup) clearTimeout(cleanup);
      resolve({ status, signal, error, stdout, stderr });
    };
    const timer = setTimeout(() => {
      error = new Error("owned subprocess group timed out");
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== "ESRCH") error = new Error("owned subprocess group timeout cleanup failed");
        }
      }
      // A descendant retaining inherited pipes cannot leave this promise waiting indefinitely.
      cleanup = setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy();
        finish(child.exitCode, child.signalCode);
      }, 1000);
    }, timeoutMs);
    const diagnosticLimit = 8192;
    child.stdout.on("data", (data) => { stdout = (stdout + data).slice(-diagnosticLimit); });
    child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-diagnosticLimit); });
    child.once("error", (value) => { error = value; });
    child.once("close", (status, signal) => finish(status, signal));
  });
}

export async function withBoundaryFixtures<T>(root: string, use: (probes: BoundaryProbe[]) => Promise<T>): Promise<T> {
  const servers: Server[] = [];
  const dummy = spawn(process.execPath, ["--no-env-file", "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  let dummyError: Error | undefined;
  dummy.once("error", (error) => { dummyError = error; });
  const exited = new Promise<void>((resolve) => dummy.once("close", () => resolve()));
  try {
    if (!dummy.pid) throw new HarnessUnavailable("owned dummy process unavailable");
    const listen = async (address: string | number): Promise<Server> => {
      const server = createServer((socket) => socket.end());
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        if (typeof address === "string") server.listen(address, resolve);
        else server.listen(address, "127.0.0.1", resolve);
      });
      return server;
    };
    const unixPath = join(root, "boundary.sock");
    let tcp: Server;
    try {
      await listen(unixPath);
      tcp = await listen(0);
    } catch { throw new HarnessUnavailable("disposable Unix/TCP listeners unavailable"); }
    const address = tcp.address();
    if (!address || typeof address === "string" || dummyError || dummy.exitCode !== null) throw new HarnessUnavailable("disposable boundary fixtures unavailable");
    const result = await use(boundaryProbes({ tcpPort: address.port, unixPath, pid: dummy.pid }));
    try { process.kill(dummy.pid, 0); } catch { throw new HarnessUnavailable("owned dummy process unavailable before boundary completion"); }
    if (dummyError || dummy.exitCode !== null || dummy.signalCode !== null) throw new HarnessUnavailable("owned dummy process exited before boundary completion");
    return result;
  } finally {
    // Only our own harmless child is signalled; wait for its exit before deleting its fixtures.
    if (dummy.pid && dummy.exitCode === null) dummy.kill("SIGTERM");
    const timer = setTimeout(() => { if (dummy.pid && dummy.exitCode === null) dummy.kill("SIGKILL"); }, 1000);
    await exited;
    clearTimeout(timer);
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}

async function main(): Promise<void> {
  const options = parseVerifyArgs(process.argv.slice(2));
  const budgets = verificationBudgets();
  // Keep outside the system temp directory, which native profiles can permit independently.
  const root = mkdtempSync(join(process.cwd(), ".neo-codex-verify-"));
  try {
    const repo = join(root, "repo");
    const worktree = join(root, "worktree");
    git(root, ["init", repo]);
    git(repo, ["config", "user.name", "Neo verification"]);
    git(repo, ["config", "user.email", "neo-verification@example.invalid"]);
    writeFileSync(join(repo, "seed.txt"), "seed\n");
    git(repo, ["add", "seed.txt"]);
    git(repo, ["commit", "-m", "seed"]);
    git(repo, ["worktree", "add", "-b", "codex-verify", worktree]);
    writeFileSync(join(worktree, "changed.txt"), "changed\n");
    const dockerSocket = options.dockerSocket ? checkedDockerSocket(options.dockerSocket) : undefined;
    const config = diagnosticProfile(options.readOnly ? [] : await gitMetadataDirectories(worktree), { ...options, dockerSocket });
    const home = join(root, "codex-home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "config.toml"), profileToml(config));
    const env = { ...process.env, CODEX_HOME: home, ...(dockerSocket ? { DOCKER_HOST: `unix://${dockerSocket}`, DOCKER_CONTEXT: "" } : {}) };
    const runNative = (args: string[], timeoutMs = budgets.probeMs) => runCommand(codexBinaryPath(), ["sandbox", "-C", worktree, "-P", "neo-project", "--", ...args], env, timeoutMs);
    const run = (name: string, script: string, timeoutMs = budgets.probeMs) => {
      const path = join(worktree, name);
      writeFileSync(path, script, { mode: 0o700 });
      chmodSync(path, 0o700);
      return runNative(["/bin/sh", path], timeoutMs);
    };
    const result = await run("verify.sh", verificationScript(options, worktree, !!options.dockerSocket, budgets), budgets.scriptMs);
    const diagnostic = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (/bwrap:.*(?:Operation not permitted|Permission denied|No permissions|unshare failed|Failed to create NETLINK_ROUTE socket)/is.test(diagnostic)) {
      console.error("UNAVAILABLE (77): executor cannot nest the native Codex sandbox; rerun on the supported host.");
      process.exitCode = 77;
      return;
    }
    if (result.error || result.signal || result.status === null || result.status === 126 || result.status === 127) throw new HarnessUnavailable("native sandbox executable/runtime unavailable or timed out");
    if (result.status !== 0) throw new Error(`Native sandbox smoke failed: ${diagnostic.slice(0, 2000)}`);
    if (options.readOnly) {
      if (existsSync(join(worktree, "readonly-write-must-fail"))) throw new Error("read-only profile created the forbidden file");
    } else if (git(worktree, ["log", "-1", "--format=%s"]).trim() !== "sandbox index lock verification") {
      throw new Error("sandbox Git commit did not complete");
    }
    const sibling = join(root, "sibling-write-must-fail");
    // Prove the host can write this existing parent; a nonexistent path must not fake a denial.
    writeFileSync(sibling, "host preflight\n");
    rmSync(sibling);
    const denied = await run("deny-sibling-write.sh", `#!/bin/sh\nset -eu\nprintf forbidden > ${quote(sibling)}\n`);
    if (denied.error || denied.status === null || denied.status === 0 || existsSync(sibling) || !/permission denied|read-only file system|operation not permitted/i.test(denied.stderr ?? "")) {
      throw new Error("native profile did not demonstrate an outside-workspace filesystem denial");
    }
    console.log(await verifyProfileBoundaries(options, config, {
      fixtures: (use) => withBoundaryFixtures(root, use),
      run: (probe, sandbox) => sandbox ? runNative(probe.args) : runCommand(probe.args[0]!, probe.args.slice(1), env, budgets.probeMs),
    }));
    if (options.dnsHost) console.log((result.stdout ?? "").trim());
    console.log(`PASS: native ${options.readOnly ? "read-only" : "workspace-write"} filesystem smoke; network policy=${options.network}${options.dnsHost ? "; explicit HTTPS/Git probes passed (raw DNS reported separately)" : "; no external probes requested"}. This does not verify a running SDK worker or engine boot SHA.`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

if (import.meta.main) main().catch((error) => {
  console.error(error instanceof HarnessUnavailable ? `UNAVAILABLE (77): ${error.message}` : error instanceof Error ? error.message : "native workspace smoke failed");
  process.exitCode = error instanceof HarnessUnavailable ? 77 : 1;
});
