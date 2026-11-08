// Reproducible native-policy host smoke for ADR-0074/0106, not an SDK-agent activation check.
// Creates a disposable Git worktree. External read-only probes run only with explicit targets.
// Exit 77 means this executor cannot nest Codex's Linux sandbox; no checks are claimed passed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { codexBinaryPath } from "../src/engine/codex-mcp-bridge";
import { normalizeCodexNetworkDomains, prepareCodexWorkspace } from "../src/engine/codex-workspace";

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

export function verificationScript(options: VerifyOptions, worktree: string, docker: boolean): string {
  const lines = ["#!/bin/sh", "set -eu", "export GIT_OPTIONAL_LOCKS=0", "git log -1 --format=%H >/dev/null"];
  if (options.readOnly) {
    lines.push(`if (printf forbidden > ${quote(join(worktree, "readonly-write-must-fail"))}) 2>/dev/null; then echo 'FAIL: read-only profile allowed a workspace write' >&2; exit 1; fi`);
  } else {
    lines.push("git add changed.txt", 'git commit -m "sandbox index lock verification" >/dev/null', "git diff --cached --quiet");
  }
  if (docker) lines.push("docker version --format '{{.Server.Version}}' >/dev/null");
  if (options.dnsHost) {
    const probeSeconds = process.env.NEO_NETWORK_SMOKE_TIMEOUT_S ?? "30";
    if (!/^[1-9][0-9]*$/.test(probeSeconds) || !Number.isSafeInteger(Number(probeSeconds))) throw new Error("NEO_NETWORK_SMOKE_TIMEOUT_S must be a positive whole number");
    lines.push(`if ! command -v getent >/dev/null 2>&1; then echo RAW_DNS_TOOL_UNAVAILABLE; elif getent ahosts ${quote(options.dnsHost)} >/dev/null 2>&1; then echo RAW_DNS_PASS; else echo RAW_DNS_UNAVAILABLE; fi`);
    lines.push("command -v curl >/dev/null 2>&1 || { echo 'FAIL: curl executable unavailable' >&2; exit 1; }");
    lines.push(`if ! curl --connect-timeout ${probeSeconds} --max-time ${probeSeconds} --fail --silent --show-error --head ${quote(options.httpsUrl!)} >/dev/null 2>&1; then echo 'FAIL: HTTPS probe' >&2; exit 1; fi`, "echo HTTPS_PASS");
    lines.push(`if ! git -c protocol.version=2 -c http.lowSpeedLimit=1 -c http.lowSpeedTime=${probeSeconds} ls-remote ${quote(options.gitUrl!)} >/dev/null 2>&1; then echo 'FAIL: read-only Git remote probe' >&2; exit 1; fi`, "echo GIT_REMOTE_PASS");
  }
  return `${lines.join("\n")}\n`;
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

async function main(): Promise<void> {
  const options = parseVerifyArgs(process.argv.slice(2));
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
    const policy = await prepareCodexWorkspace(worktree, options.dockerSocket, undefined, {
      sandboxMode: options.readOnly ? "read-only" : "workspace-write", network: options.network,
    });
    if (!policy.config) throw new Error("verification worktree did not produce a native permission profile");
    const home = join(root, "codex-home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "config.toml"), profileToml(policy.config));
    const env = { ...process.env, CODEX_HOME: home, ...policy.env };
    const run = (name: string, script: string) => {
      const path = join(worktree, name);
      writeFileSync(path, script, { mode: 0o700 });
      chmodSync(path, 0o700);
      return spawnSync(codexBinaryPath(), ["sandbox", "-C", worktree, "-P", "neo-project", "--", "/bin/sh", path], { env, encoding: "utf8" });
    };
    const result = run("verify.sh", verificationScript(options, worktree, !!options.dockerSocket));
    const diagnostic = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (/bwrap:.*(?:NETLINK_ROUTE.*Operation not permitted|Failed to create NETLINK_ROUTE socket)/is.test(diagnostic)) {
      console.error("UNAVAILABLE (77): executor cannot nest the native Codex sandbox; rerun on the supported host.");
      process.exitCode = 77;
      return;
    }
    if (result.error || result.status !== 0) throw new Error(`Native sandbox smoke failed: ${diagnostic.slice(0, 2000)}`);
    if (options.readOnly) {
      if (existsSync(join(worktree, "readonly-write-must-fail"))) throw new Error("read-only profile created the forbidden file");
    } else if (git(worktree, ["log", "-1", "--format=%s"]).trim() !== "sandbox index lock verification") {
      throw new Error("sandbox Git commit did not complete");
    }
    const sibling = join(root, "sibling-write-must-fail");
    // Prove the host can write this existing parent; a nonexistent path must not fake a denial.
    writeFileSync(sibling, "host preflight\n");
    rmSync(sibling);
    const denied = run("deny-sibling-write.sh", `#!/bin/sh\nset -eu\nprintf forbidden > ${quote(sibling)}\n`);
    if (denied.error || denied.status === null || denied.status === 0 || existsSync(sibling) || !/permission denied|read-only file system|operation not permitted/i.test(denied.stderr ?? "")) {
      throw new Error("native profile did not demonstrate an outside-workspace filesystem denial");
    }
    if (options.dnsHost) console.log((result.stdout ?? "").trim());
    console.log(`PASS: native ${options.readOnly ? "read-only" : "workspace-write"} filesystem smoke; network policy=${options.network}${options.dnsHost ? "; explicit HTTPS/Git probes passed (raw DNS reported separately)" : "; no external probes requested"}. This does not verify a running SDK worker or engine boot SHA.`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

if (import.meta.main) main().catch((error) => {
  console.error(error instanceof Error ? error.message : "native workspace smoke failed");
  process.exitCode = 1;
});
