import { afterEach, expect, test, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

test("a bounded command receives only the explicitly supplied input and then EOF", async () => {
  const input = "first\nمراجعة\n";
  const sent = await runCommand(["cat"], { cwd, stdin: Buffer.from(input), timeoutMs: 2000 });
  expect(sent).toMatchObject({ exit: 0, stdout: input, truncated: false, timedOut: false });
  expect(await runCommand(["cat"], { cwd, timeoutMs: 2000 })).toMatchObject({ exit: 0, stdout: "", timedOut: false });
});

test("UTF-8 byte order marks inside output survive arbitrary pipe boundaries", async () => {
  const stdout = new ReadableStream<Uint8Array>({ start(controller) {
    for (const part of ["\uFEFFheader\n", "\uFEFFfirst\n", "next\n"]) controller.enqueue(Buffer.from(part));
    controller.close();
  } });
  const child = { stdout, stderr: undefined, exited: Promise.resolve(0), pid: -1 };
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => child) as unknown as typeof Bun.spawn);
  try {
    const result = await runCommand(["fixture"], { cwd, timeoutMs: 0 });
    expect(result.stdout).toBe("header\n\uFEFFfirst\nnext\n");
  } finally { spawn.mockRestore(); }
});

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

/** Own the escaped process explicitly: a command group cannot kill another session. */
async function escapedPipes(parentExits: boolean, abort: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "rc-escaped-"));
  const pidFile = join(dir, "pid");
  const readyFile = join(dir, "ready");
  const ac = new AbortController();
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (abort) abortTimer = setTimeout(() => ac.abort(), 300);
    const r = await runCommand(["sh", "-c", `
      setsid sh -c 'echo $$ > "$PID_FILE"; printf escaped-out; printf escaped-err >&2; touch "$READY_FILE"; sleep 3' &
      while [ ! -f "$READY_FILE" ]; do sleep 0.01; done
      ${parentExits ? "exit 0" : "wait"}
    `], { cwd, timeoutMs: abort ? 0 : 300, signal: ac.signal, env: { PID_FILE: pidFile, READY_FILE: readyFile } });
    expect(existsSync(readyFile)).toBe(true);
    expect(r.exit).toBeNull();
    expect(r.timedOut).toBe(!abort);
    expect(r.stdout).toContain("escaped-out");
    expect(r.stderr).toContain("escaped-err");
    expect(r.durationMs).toBeLessThan(1500); // never wait for the escaped child's three-second pipe closure
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (pid > 1) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const parentExits of [false, true]) {
  for (const abort of [false, true]) {
    test(`${abort ? "abort" : "timeout"} completes with escaped output pipes when parent ${parentExits ? "already exited" : "exits after stop"}`, () => escapedPipes(parentExits, abort));
  }
}

test("an already aborted command stops without reporting a timeout", async () => {
  const ac = new AbortController();
  ac.abort();
  const r = await runCommand(["sleep", "3"], { cwd, signal: ac.signal, timeoutMs: 0 });
  expect(r.exit).toBeNull();
  expect(r.timedOut).toBe(false);
  expect(r.durationMs).toBeLessThan(1500);
});

test("an already aborted command never starts a child process", async () => {
  const ac = new AbortController();
  ac.abort();
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => { throw new Error("aborted command must not spawn"); }) as unknown as typeof Bun.spawn);
  try {
    const result = await runCommand(["sleep", "3"], { cwd, signal: ac.signal });
    expect(spawn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false });
    expect(result.spawnError).toBeUndefined();
  } finally { spawn.mockRestore(); }
});

test("pre-aborted missing executable is cancellation, while an empty command still fails validation", async () => {
  const ac = new AbortController();
  ac.abort();
  const result = await runCommand(["neo-no-such-pre-aborted-executable-1295"], { cwd, signal: ac.signal });
  expect(result).toMatchObject({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false });
  expect(result.spawnError).toBeUndefined();
  expect((await runCommand([], { cwd, signal: ac.signal })).spawnError).toBe("empty command");
});

test("explicit zero timeout preserves normal output drain despite configured timeout", async () => {
  setRunCommandCfg({ ...DEFAULT_RUN_COMMAND_CFG, timeoutMs: 1 });
  const r = await runCommand(["sh", "-c", "printf before; sleep 0.05; printf after; printf stderr >&2"], { cwd, timeoutMs: 0 });
  expect(r).toMatchObject({ exit: 0, timedOut: false, stdout: "beforeafter", stderr: "stderr", truncated: false });
});

for (const parentExits of [false, true]) {
  test(`stop drains produced output before queued read continuations when parent ${parentExits ? "already exited" : "exits after stop"}`, async () => {
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(resolve => { resolveExit = resolve; });
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const streams = [0, 1].map(() => new ReadableStream<Uint8Array>({
      start(controller) { controllers.push(controller); },
    }));
    const signals: string[] = [];
    const fake = { pid: 0, stdout: streams[0], stderr: streams[1], exited, kill: (signal: string) => { signals.push(signal); } };
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => fake) as unknown as typeof Bun.spawn);
    // A fake pid must never signal this test process or any real process group.
    const kill = spyOn(process, "kill").mockImplementation((() => { throw new Error("fake process group"); }) as typeof process.kill);
    const ac = new AbortController();
    try {
      const pending = runCommand(["controlled-child"], { cwd, signal: ac.signal });
      if (parentExits) {
        resolveExit(0);
        queueMicrotask(() => ac.abort());
      } else {
        ac.abort();
        resolveExit(0);
      }
      // Both pipes have produced their bytes before cancellation, but the exit/abort
      // callbacks above run before either pending reader.read() continuation.
      controllers[0]!.enqueue(new Uint8Array([0xe2]));
      controllers[0]!.enqueue(new Uint8Array([0x82, 0xac]));
      controllers[0]!.enqueue(new TextEncoder().encode("stdout"));
      controllers[1]!.enqueue(new TextEncoder().encode("stderr"));
      const result = await pending;
      expect(result).toMatchObject({ exit: null, timedOut: false, stdout: "€stdout", stderr: "stderr", truncated: false });
      expect(signals).toContain("SIGKILL");
      expect(result.durationMs).toBeLessThan(1500);
      for (const stream of streams) expect(stream.locked).toBe(false);
    } finally {
      spawn.mockRestore();
      kill.mockRestore();
    }
  });
}

test("continuously readable post-exit pipes cannot starve the configured stop deadline", async () => {
  setRunCommandCfg({ ...DEFAULT_RUN_COMMAND_CFG, killGraceMs: 25 });
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>(resolve => { resolveExit = resolve; });
  let pulls = 0;
  const streams = [0, 1].map(() => new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new TextEncoder().encode("chatty"));
    },
    cancel() { return new Promise<void>(() => {}); },
  }));
  const fake = { pid: 0, stdout: streams[0], stderr: streams[1], exited, kill: () => {} };
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => fake) as unknown as typeof Bun.spawn);
  const kill = spyOn(process, "kill").mockImplementation((() => { throw new Error("fake process group"); }) as typeof process.kill);
  const ac = new AbortController();
  try {
    const pending = runCommand(["controlled-chatty-child"], { cwd, signal: ac.signal, maxOutputChars: 4 });
    ac.abort();
    resolveExit(0);
    const result = await pending;
    expect(result).toMatchObject({ exit: null, timedOut: false, truncated: true });
    expect(result.stdout).toBe("chat\n[output truncated at 4 chars]");
    expect(result.stderr).toBe("chat\n[output truncated at 4 chars]");
    expect(pulls).toBeGreaterThan(10);
    expect(result.durationMs).toBeLessThan(1500);
    for (const stream of streams) expect(stream.locked).toBe(false);
  } finally {
    spawn.mockRestore();
    kill.mockRestore();
  }
});

for (const chattyPipe of ["stdout", "stderr"] as const) {
  test(`a readable ${chattyPipe} cannot starve SIGKILL before the stopped parent exits`, async () => {
    setRunCommandCfg({ ...DEFAULT_RUN_COMMAND_CFG, killGraceMs: 25 });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(resolve => { resolveExit = resolve; });
    let clock = 1000;
    let stoppedClock = false;
    let pulls = 0;
    let fallback = false;
    const kills: { signal: string; beforeFallback: boolean }[] = [];
    const chatty = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (stoppedClock) clock += 5;
        if (++pulls === 100) {
          // A broken implementation must terminate too, so its post-exit kill cannot
          // masquerade as the SIGKILL that should have stopped this living parent.
          fallback = true;
          controller.close();
          resolveExit(0);
          return;
        }
        controller.enqueue(new TextEncoder().encode("chatty"));
      },
      cancel() { return new Promise<void>(() => {}); },
    });
    const peer = new ReadableStream<Uint8Array>({ cancel() { return new Promise<void>(() => {}); } });
    const fake = { pid: 0, stdout: chattyPipe === "stdout" ? chatty : peer, stderr: chattyPipe === "stderr" ? chatty : peer, exited, kill: () => {} };
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => fake) as unknown as typeof Bun.spawn);
    const kill = spyOn(process, "kill").mockImplementation(((_pid: number, signal: string) => {
      kills.push({ signal, beforeFallback: !fallback });
      if (signal === "SIGKILL") resolveExit(0); // SIGTERM deliberately leaves the parent alive.
      return true;
    }) as typeof process.kill);
    const now = spyOn(Date, "now").mockImplementation(() => clock);
    const ac = new AbortController();
    try {
      const pending = runCommand(["controlled-term-resistant-child"], { cwd, signal: ac.signal, maxOutputChars: 4 });
      ac.abort();
      stoppedClock = true;
      const result = await pending;
      expect(kills).toContainEqual({ signal: "SIGTERM", beforeFallback: true });
      expect(kills).toContainEqual({ signal: "SIGKILL", beforeFallback: true });
      expect(fallback).toBe(false);
      expect(result).toMatchObject({ exit: null, timedOut: false, truncated: true });
      expect(result[chattyPipe]).toBe("chat\n[output truncated at 4 chars]");
      expect(result[chattyPipe === "stdout" ? "stderr" : "stdout"]).toBe("");
      expect(chatty.locked).toBe(false);
      expect(peer.locked).toBe(false);
    } finally {
      spawn.mockRestore();
      kill.mockRestore();
      now.mockRestore();
    }
  });
}

for (const cancellation of ["reject", "pending"] as const) {
  test(`stopped capture returns with preserved capped output when cancellation is ${cancellation}`, async () => {
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(resolve => { resolveExit = resolve; });
    const streams = ["abcdefgh", "stderr"].map(text => new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(text)); },
      cancel() { return cancellation === "reject" ? Promise.reject(new Error("cancel failed")) : new Promise<void>(() => {}); },
    }));
    const signals: string[] = [];
    const fake = { pid: 987654, stdout: streams[0], stderr: streams[1], exited, kill: () => {} };
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => fake) as unknown as typeof Bun.spawn);
    const kill = spyOn(process, "kill").mockImplementation(((_pid: number, signal: string) => { signals.push(signal); if (signal === "SIGTERM") resolveExit(0); return true; }) as typeof process.kill);
    try {
      const r = await runCommand(["controlled-child"], { cwd, timeoutMs: 10, maxOutputChars: 4 });
      expect(r).toMatchObject({ exit: null, timedOut: true, truncated: true });
      expect(r.stdout).toBe("abcd\n[output truncated at 4 chars]");
      expect(r.stderr).toBe("stde\n[output truncated at 4 chars]");
      expect(signals).toContain("SIGKILL");
      await Bun.sleep(0); // cancellation settles pending reads even if its own promise never settles
      for (const stream of streams) expect(stream.locked).toBe(false);
    } finally {
      spawn.mockRestore();
      kill.mockRestore();
    }
  });
}

test("engine-only replacement environment excludes all ambient names and bypasses merge defaults", async () => {
  const originalSpawn = Bun.spawn;
  const environments: Record<string, string | undefined>[] = [];
  const ambientName = "NEO_TEST_RUN_COMMAND_REPLACE_AMBIENT";
  process.env[ambientName] = "synthetic-ambient";
  setRunCommandScrub({ mode: "strip", inherit: new Set(), engineKeys: new Set(), relayKeys: new Set() });
  const spawn = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: { env?: Record<string, string | undefined> }) => {
    environments.push({ ...options.env });
    return originalSpawn(command, options);
  }) as unknown as typeof Bun.spawn);
  try {
    const explicit = { NEO_EXPLICIT_ONLY: "synthetic-explicit" };
    expect((await runCommand(["/bin/true"], { cwd, env: explicit, replaceEnv: true })).exit).toBe(0);
    expect(Object.keys(environments[0]!).sort()).toEqual(Object.keys(explicit).sort());
    expect(environments[0]!.NEO_EXPLICIT_ONLY).toBe("synthetic-explicit");
    expect((await runCommand(["/bin/true"], { cwd, replaceEnv: true })).exit).toBe(0);
    expect(Object.keys(environments[1]!)).toEqual([]);
    expect((await runCommand(["/bin/true"], { cwd, env: explicit })).exit).toBe(0);
    expect(Object.keys(environments[2]!).sort()).toEqual(Object.keys({ ...runCommandBaseEnv(), ...explicit }).sort());
    expect(environments[2]![ambientName]).toBe("synthetic-ambient");
    expect(explicit).toEqual({ NEO_EXPLICIT_ONLY: "synthetic-explicit" });
  } finally {
    spawn.mockRestore();
    delete process.env[ambientName];
  }
});
