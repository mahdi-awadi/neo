import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUN_COMMAND_CFG, readRunCommandCfg, runCommand, runCommandBaseEnv, setRunCommandCfg, setRunCommandScrub,
} from "../src/engine/run-command";

afterEach(() => {
  setRunCommandCfg(DEFAULT_RUN_COMMAND_CFG);
  setRunCommandScrub(undefined);
  delete process.env[ENGINE_KEY];
});

const cwd = tmpdir();
/** An engine-only env NAME for the scrub tests; its value is random per run. */
const ENGINE_KEY = "NEO_TEST_ENGINE_ONLY_NAME";

test("exit code and output", async () => {
  const r = await runCommand(["sh", "-c", "echo out; echo err >&2; exit 3"], { cwd });
  expect(r.exit).toBe(3);
  expect(r.stdout).toBe("out\n");
  expect(r.stderr).toBe("err\n");
  expect(r.timedOut).toBe(false);
  expect(r.truncated).toBe(false);
  expect(r.spawnError).toBeUndefined();
});

test("missing binary, missing cwd, empty cmd: spawnError, no throw", async () => {
  for (const [cmd, dir] of [[["no-such-binary-xyz"], cwd], [["true"], "/no/such/dir-xyz"], [[], cwd]] as const) {
    const r = await runCommand([...cmd], { cwd: dir });
    expect(r.exit).toBeNull();
    expect(r.spawnError).toBeTruthy();
  }
});

test("timeout kills the command", async () => {
  const t0 = Date.now();
  const r = await runCommand(["sh", "-c", "sleep 30"], { cwd, timeoutMs: 300 });
  expect(r.timedOut).toBe(true);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test("timeout kills the whole process group", async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "rc-")), "pid");
  const r = await runCommand(["sh", "-c", `sleep 100 & echo $! > ${pidFile}; wait`], { cwd, timeoutMs: 400 });
  expect(r.timedOut).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(pid).toBeGreaterThan(1);
  await Bun.sleep(200);
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  expect(alive).toBe(false);
});

test("abort behaves like a timeout but timedOut stays false", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const r = await runCommand(["sh", "-c", "sleep 30"], { cwd, signal: ac.signal });
  expect(r.timedOut).toBe(false);
  expect(r.exit).toBeNull();
  expect(r.durationMs).toBeLessThan(3000);
});

test("output is capped at the head with a marker", async () => {
  const r = await runCommand(["sh", "-c", "head -c 1000000 /dev/zero | tr '\\0' a"], { cwd, maxOutputChars: 1000 });
  expect(r.truncated).toBe(true);
  expect(r.stdout).toContain("[output truncated at 1000 chars]");
  expect(r.stdout.length).toBeLessThan(1100);
  expect(r.stdout.startsWith("aaaa")).toBe(true);
  expect(r.exit).toBe(0);
});

test("scrub strips engine keys from the child env", async () => {
  process.env[ENGINE_KEY] = crypto.randomUUID();
  setRunCommandScrub({ engineKeys: new Set([ENGINE_KEY]), relayKeys: new Set(), inherit: new Set([ENGINE_KEY]), mode: "report" });
  const r = await runCommand(["env"], { cwd });
  expect(r.stdout).not.toContain(ENGINE_KEY);
  expect(r.stdout).toContain("PATH=");
});

test("no scrub: only allow-listed names reach the child", async () => {
  process.env[ENGINE_KEY] = crypto.randomUUID();
  const r = await runCommand(["env"], { cwd });
  const allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TERM", "SHELL", "TZ", "BUN_INSTALL", "NODE_ENV", "PWD", "SHLVL", "_", "OLDPWD"]);
  const names = r.stdout.split("\n").filter(Boolean).map((l) => l.split("=")[0]!);
  expect(names).not.toContain(ENGINE_KEY);
  for (const n of names) expect(allowed.has(n)).toBe(true);
  expect(Object.keys(runCommandBaseEnv())).not.toContain(ENGINE_KEY);
});

test("opts.env merges over the base", async () => {
  const r = await runCommand(["sh", "-c", "echo $FOO"], { cwd, env: { FOO: "bar" } });
  expect(r.stdout).toBe("bar\n");
});

test("readRunCommandCfg keeps defaults for bad values", () => {
  expect(readRunCommandCfg(undefined)).toEqual(DEFAULT_RUN_COMMAND_CFG);
  expect(readRunCommandCfg({ timeoutMs: -1, maxOutputChars: "5", killGraceMs: 0 })).toEqual(DEFAULT_RUN_COMMAND_CFG);
  expect(readRunCommandCfg({ timeoutMs: Infinity })).toEqual(DEFAULT_RUN_COMMAND_CFG);
  expect(readRunCommandCfg({ timeoutMs: 1000, maxOutputChars: 50, killGraceMs: 10 })).toEqual({ timeoutMs: 1000, maxOutputChars: 50, killGraceMs: 10 });
});
