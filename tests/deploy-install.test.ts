import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TARGET, parseArgs, planBuild } from "../tools/deploy/build-shim";
import { checkConfig, type StatFn } from "../tools/deploy/shim/host-config";
import { keygen } from "../tools/deploy/keygen";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "tools/deploy/install-host.sh");
const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAbcdefghijklmnopqrstuvwxyz0123456789ABCDEFG neo-engine@dev-prod-1";

let tmp = "";
let args: Record<string, string>;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "install-"));
  // A fake shim: --check-config fails when the config text contains BAD.
  const shim = join(tmp, "shim");
  writeFileSync(shim, '#!/bin/sh\nif [ "$1" = "--check-config" ] && grep -q BAD "$2"; then exit 78; fi\nexit 0\n');
  chmodSync(shim, 0o755);
  writeFileSync(join(tmp, "k.pub"), `${PUB}\n`);
  writeFileSync(join(tmp, "config.json"), "{}\n");
  args = {
    "--pubkey": join(tmp, "k.pub"), "--from": "203.0.113.5,2001:db8::5", "--shim": shim,
    "--sha256": createHash("sha256").update(readFileSync(shim)).digest("hex"), "--config": join(tmp, "config.json"),
  };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (over: Record<string, string> = {}, extra: string[] = ["--print"]) => {
  const a = { ...args, ...over };
  const argv = Object.entries(a).flatMap(([k, v]) => [k, v]);
  const r = Bun.spawnSync(["bash", SCRIPT, ...argv, ...extra], { cwd: tmp, env: { PATH: process.env.PATH ?? "" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("install-host.sh --print (AC 5.2.13)", () => {
  test("prints the authorized_keys line, root-owned 0644", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(`restrict,from="203.0.113.5,2001:db8::5",command="/usr/local/libexec/neo-deploy/shim" ${PUB}`);
    expect(r.out).toMatch(/authorized_keys \(owner root:root, mode 0644\)/);
  });
  test("prints the sshd drop-in with ForceCommand and every no line, then sshd -t before the reload", () => {
    const r = run();
    expect(r.out).toContain("ForceCommand /usr/local/libexec/neo-deploy/shim");
    for (const l of ["AllowTcpForwarding", "AllowAgentForwarding", "AllowStreamLocalForwarding", "X11Forwarding", "PermitTTY", "PermitTunnel", "PermitUserRC"])
      expect(r.out).toContain(`${l} no`);
    expect(r.out.indexOf("+ sshd -t")).toBeGreaterThan(0);
    expect(r.out.indexOf("+ sshd -t")).toBeLessThan(r.out.indexOf("+ systemctl reload sshd"));
  });
  test("checks the installed config as the service user, and verifies the drop-in with sshd -T", () => {
    const r = run();
    expect(r.out).toContain('+ runuser -u neo-deploy -- /usr/local/libexec/neo-deploy/shim --check-config /etc/neo-deploy/config.json');
    expect(r.out.indexOf("+ runuser -u neo-deploy")).toBeGreaterThan(r.out.indexOf("+ install -o root -g neo-deploy -m 0640"));
    expect(r.out.indexOf("+ sshd -T -C user=neo-deploy")).toBeGreaterThan(r.out.indexOf("+ systemctl reload sshd"));
  });
  test("writes nothing: the temp folder is unchanged", () => {
    const before = readdirSync(tmp).sort();
    run();
    expect(readdirSync(tmp).sort()).toEqual(before);
  });
  test("refuses a non-ed25519 key", () => {
    writeFileSync(join(tmp, "rsa.pub"), "ssh-rsa AAAAB3NzaC1yc2E x\n");
    const r = run({ "--pubkey": join(tmp, "rsa.pub") });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("ed25519");
  });
  test("refuses a key line that smuggles options", () => {
    writeFileSync(join(tmp, "o.pub"), `command="x" ${PUB}\n`);
    expect(run({ "--pubkey": join(tmp, "o.pub") }).code).not.toBe(0);
  });
  test.each(["", ",", "1.2.3.4,", 'a"b', "1.2.3.4 5.6.7.8"])("refuses --from %p", (from) => {
    const r = run({ "--from": from });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--from");
  });
  test("refuses a checksum mismatch", () => {
    const r = run({ "--sha256": "0".repeat(64) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("checksum mismatch");
  });
  test("refuses a config that fails --check-config", () => {
    writeFileSync(join(tmp, "bad.json"), "BAD\n");
    const r = run({ "--config": join(tmp, "bad.json") });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("does not validate");
  });
  test("refuses a real run when not root, and an unknown argument", () => {
    if (process.getuid?.() !== 0) expect(run({}, []).err).toContain("run as root");
    expect(run({}, ["--bogus"]).code).not.toBe(0);
  });
  test("the script is strict and quotes through shellcheck when present", () => {
    expect(readFileSync(SCRIPT, "utf8")).toContain("set -euo pipefail");
    if (Bun.which("shellcheck")) expect(Bun.spawnSync(["shellcheck", SCRIPT]).exitCode).toBe(0);
  });
});

describe("keygen (AC 5.2.14)", () => {
  test("makes a 0600 key in a 0700 folder and returns only the public line", () => {
    const dir = join(tmp, "ssh");
    const r = keygen("prod-1", dir);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.publicLine.startsWith("ssh-ed25519 ")).toBe(true);
    expect(r.publicLine).not.toContain("PRIVATE");
    expect(statSync(r.keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(r.keyPath, "utf8")).toContain("PRIVATE KEY");
  });
  test("refuses an existing key and leaves it untouched", () => {
    const dir = join(tmp, "ssh");
    const first = keygen("prod-1", dir);
    if (!first.ok) throw new Error("setup");
    const before = readFileSync(first.keyPath, "utf8");
    expect(keygen("prod-1", dir).ok).toBe(false);
    expect(readFileSync(first.keyPath, "utf8")).toBe(before);
  });
  test("refuses a bad host name; the CLI prints only the public line on stdout", () => {
    expect(keygen("../x", join(tmp, "s")).ok).toBe(false);
    const r = Bun.spawnSync(["bun", join(ROOT, "tools/deploy/keygen.ts"), "h1", "--dir", join(tmp, "cli")]);
    expect(r.exitCode).toBe(0);
    const out = r.stdout.toString();
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toStartWith("ssh-ed25519 ");
    expect(existsSync(join(tmp, "cli", "neo-deploy-h1"))).toBe(true);
  });
});

describe("host-config.example.json and build-shim", () => {
  test("the example passes checkConfig", () => {
    const stat: StatFn = (p) => ({ uid: 0, mode: p.endsWith(".json") ? 0o644 : p.includes(".") ? 0o640 : 0o755, isDirectory: () => !p.includes("."), isFile: () => p.includes(".") });
    const r = checkConfig(join(ROOT, "tools/deploy/host-config.example.json"), { uid: 1001, stat });
    expect(r).toMatchObject({ ok: true });
  });
  test("--dry-run prints the exact bun build --compile argv", () => {
    const p = planBuild({ root: "/r", version: "0.1.0", sha: "abc", target: DEFAULT_TARGET });
    expect(p.argv).toEqual([
      "bun", "build", "--compile", "--target=bun-linux-x64-baseline",
      '--define=NEO_SHIM_VERSION="0.1.0"', '--define=NEO_SHIM_BUILD="abc"',
      "/r/tools/deploy/shim/main.ts", "--outfile=/r/dist/neo-deploy-shim-0.1.0-bun-linux-x64-baseline",
    ]);
    const r = Bun.spawnSync(["bun", join(ROOT, "tools/deploy/build-shim.ts"), "--dry-run", "--target", "bun-linux-arm64"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("bun build --compile --target=bun-linux-arm64");
    expect(r.stdout.toString()).toContain("dist/neo-deploy-shim-1.0.0-bun-linux-arm64");
  });
  test("a built binary answers with the defined version and build (not the source fallback)", () => {
    const out = join(tmp, "shim-bin");
    const plan = planBuild({ root: ROOT, version: "7.8.9", sha: "cafe1234", target: DEFAULT_TARGET });
    const argv = plan.argv.map((a) => (a.startsWith("--outfile=") ? `--outfile=${out}` : a));
    const b = Bun.spawnSync(argv, { cwd: ROOT });
    expect(b.exitCode).toBe(0);
    // As root the shim refuses before reading anything; its envelope still names the build that answered.
    const r = Bun.spawnSync([out], { env: { PATH: process.env.PATH ?? "", SSH_ORIGINAL_COMMAND: "neo-deploy version e30" } });
    const j = JSON.parse(r.stdout.toString()) as { shim: { version: string; build: string } };
    expect(j.shim).toEqual({ version: "7.8.9", build: "cafe1234" });
  }, 60_000);
  test("rejects an unknown target", () => {
    expect(parseArgs(["--target", "bun-windows-x64"])).toHaveProperty("error");
  });
});
