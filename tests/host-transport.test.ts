import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DEPLOY_CFG } from "../src/engine/deploy-cfg";
import type { HostEntry } from "../src/engine/deploy-types";
import { checkKeyFile, fakeTransport, knownHostsLine, sshArgv, sshTransport, writeKnownHosts, type HostCallEvent } from "../src/engine/host-transport";
import type { RunCommandResult } from "../src/engine/run-command";

const cfg = DEFAULT_DEPLOY_CFG.ssh;
const tmp = (): string => mkdtempSync(join(tmpdir(), "ht-"));
const host = (port = 22, key = "/k/key", addresses: string[] = []): HostEntry => ({
  name: "prod-1", env: "prod", local: false, addresses, aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "10.0.0.5", port, user: "neo-deploy", key, hostKey: "ssh-ed25519 AAAAhostkey" },
});
const OP = "op-12345678";
const goodOut = JSON.stringify({ v: 1, ok: true, verb: "version", opId: OP, shim: { version: "1.0.0", build: "x" } });
const res = (p: Partial<RunCommandResult>): RunCommandResult => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1, ...p });

function goodKey(): string {
  const f = join(tmp(), "key");
  writeFileSync(f, "k", { mode: 0o600 });
  chmodSync(f, 0o600);
  return f;
}

describe("sshArgv", () => {
  for (const port of [22, 2222]) {
    test(`spec 5.3 list, port ${port}`, () => {
      const a = sshArgv(host(port), "/kh/prod-1", "neo-deploy/1 version abc", cfg);
      expect(a).toEqual([
        "ssh", "-F", "/dev/null", "-i", "/k/key", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=/kh/prod-1", "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ForwardAgent=no",
        "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no", "-o", "ControlMaster=no",
        "-o", "ControlPath=none", "-o", "RequestTTY=no", "-o", "UpdateHostKeys=no",
        "-p", String(port), "neo-deploy@10.0.0.5", "neo-deploy/1", "version", "abc",
      ]);
    });
  }
  test("refuses a command that is not a protocol request", () => {
    expect(() => sshArgv(host(), "/kh", "rm -rf /", cfg)).toThrow();
  });
});

describe("knownHostsLine / writeKnownHosts", () => {
  test("port 22 is the bare address", () => expect(knownHostsLine(host())).toBe("10.0.0.5 ssh-ed25519 AAAAhostkey"));
  test("other port is bracketed", () => expect(knownHostsLine(host(2222))).toBe("[10.0.0.5]:2222 ssh-ed25519 AAAAhostkey"));
  test("extra addresses add a line each, no duplicates", () => {
    expect(knownHostsLine(host(2222, "/k", ["10.0.0.5", "h.example"])).split("\n")).toEqual([
      "[10.0.0.5]:2222 ssh-ed25519 AAAAhostkey", "[h.example]:2222 ssh-ed25519 AAAAhostkey",
    ]);
  });
  test("writes one 0600 file per remote host and skips local", () => {
    const dir = join(tmp(), "kh");
    writeKnownHosts(dir, [host(), { ...host(), name: "here", local: true }]);
    expect(readFileSync(join(dir, "prod-1"), "utf8")).toBe("10.0.0.5 ssh-ed25519 AAAAhostkey\n");
    expect(() => readFileSync(join(dir, "here"))).toThrow();
  });
  test("an unsafe host name is skipped with one report; the other hosts are still written (review 21)", () => {
    const dir = join(tmp(), "kh");
    const reports: Array<{ host: string; why: string }> = [];
    const skipped = writeKnownHosts(dir, [{ ...host(), name: "../x" }, host(), { ...host(), name: "prod-2" }], (s) => reports.push(s));
    expect(skipped.map((s) => s.host)).toEqual(["../x"]);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.why).toContain("not safe");
    expect(readFileSync(join(dir, "prod-1"), "utf8")).toContain("ssh-ed25519");
    expect(readFileSync(join(dir, "prod-2"), "utf8")).toContain("ssh-ed25519");
    expect(() => readFileSync(join(dir, "..", "x"))).toThrow();
  });
});

describe("checkKeyFile", () => {
  const uid = process.getuid!();
  test("accepts a 0600 file we own", () => expect(checkKeyFile(goodKey(), uid).ok).toBe(true));
  test("refuses missing", () => expect(checkKeyFile(join(tmp(), "nope"), uid).ok).toBe(false));
  test("refuses a directory", () => {
    const d = join(tmp(), "d");
    mkdirSync(d, { mode: 0o700 });
    expect(checkKeyFile(d, uid).ok).toBe(false);
  });
  test("refuses mode 0640", () => {
    const f = goodKey();
    chmodSync(f, 0o640);
    expect(checkKeyFile(f, uid).ok).toBe(false);
  });
  test("refuses another owner", () => expect(checkKeyFile(goodKey(), uid + 1).ok).toBe(false));
  test("a fake stat with a foreign uid is refused", () => {
    const fake = (() => ({ isFile: () => true, mode: 0o100600, uid: 5 })) as never;
    expect(checkKeyFile("/x", 0, fake).ok).toBe(false);
  });
});

describe("sshTransport", () => {
  const make = (run: (cmd: string[], o: Record<string, unknown>) => Promise<RunCommandResult>, key = goodKey()) => {
    const events: HostCallEvent[] = [];
    const seen: Array<{ cmd: string[]; o: Record<string, unknown> }> = [];
    const t = sshTransport({
      run: (async (cmd: string[], o: Record<string, unknown>) => { seen.push({ cmd, o }); return run(cmd, o); }) as never,
      cfg, knownHostsDir: "/kh", engineUid: process.getuid!(), record: (e) => events.push(e),
    });
    return { t, events, seen, h: host(22, key) };
  };

  test("a key refusal spawns nothing and is typed key", async () => {
    const m = make(async () => res({}), join(tmp(), "missing"));
    const r = await m.t.call(m.h, "version", { opId: OP });
    expect(r).toMatchObject({ ok: false, error: { kind: "key" } });
    expect(m.seen).toHaveLength(0);
    expect(m.events[0]).toMatchObject({ ok: false, error: "key" });
  });

  test("good call: env has no agent vars, timeout is callTimeoutMs, record has no payload", async () => {
    const m = make(async () => res({ stdout: goodOut }));
    const r = await m.t.call(m.h, "version", { opId: OP });
    expect(r.ok).toBe(true);
    const o = m.seen[0]!.o;
    expect(o.timeoutMs).toBe(cfg.callTimeoutMs);
    expect(Object.keys(o.env as object)).not.toContain("SSH_AUTH_SOCK");
    expect(Object.keys(o.env as object)).not.toContain("SSH_AGENT_PID");
    expect(m.seen[0]!.cmd[0]).toBe("ssh");
    expect(Object.keys(m.events[0]!).sort()).toEqual(["exit", "host", "verb", "ms", "ok", "opId"].sort());
    expect(m.events[0]).toMatchObject({ host: "prod-1", verb: "version", opId: OP, ok: true, exit: 0 });
  });

  test("exit 255 is ssh", async () => {
    const m = make(async () => res({ exit: 255, stderr: "Connection refused" }));
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "ssh", exit: 255 } });
  });
  test("host key verification failed is host_key", async () => {
    const m = make(async () => res({ exit: 255, stderr: "Host key verification failed." }));
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "host_key" } });
  });
  test("timeout", async () => {
    const m = make(async () => res({ exit: null, timedOut: true }));
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "timeout" } });
  });
  test("spawn error", async () => {
    const m = make(async () => res({ exit: null, spawnError: "ENOENT" }));
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "spawn" } });
  });
  test("bad stdout is protocol", async () => {
    const m = make(async () => res({ stdout: "hello" }));
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "protocol" } });
    expect(m.events[0]).toMatchObject({ ok: false, error: "protocol" });
  });
  test("a thrown run is spawn, not a throw", async () => {
    const m = make(async () => { throw new Error("boom"); });
    expect(await m.t.call(m.h, "version", { opId: OP })).toMatchObject({ ok: false, error: { kind: "spawn" } });
  });
  test("a shim error answer is a parsed answer", async () => {
    const out = JSON.stringify({ v: 1, ok: false, verb: "version", opId: OP, error: { code: "busy", message: "m" }, shim: { version: "1", build: "x" } });
    const m = make(async () => res({ exit: 64, stdout: out }));
    const r = await m.t.call(m.h, "version", { opId: OP });
    expect(r).toMatchObject({ ok: true, res: { ok: false } });
  });
});

describe("fakeTransport", () => {
  test("records calls without payload", async () => {
    const f = fakeTransport(() => ({ ok: false, error: { kind: "timeout", detail: "x" } }));
    await f.call(host(), "status", { opId: OP });
    expect(f.calls).toEqual([{ host: "prod-1", verb: "status", opId: OP }]);
  });
});
