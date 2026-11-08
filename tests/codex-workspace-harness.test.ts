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
