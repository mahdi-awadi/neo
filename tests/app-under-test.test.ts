// ADR-0115 P1b T7: the app under test — start on a free loopback port, wait for ready, stop the process group.
// Uses the tiny Bun fixture server (no browser, no model).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startApp, realAppDeps, type AppDeps, type AppSpec } from "../src/engine/app-under-test";
import type { RunCommandResult } from "../src/engine/run-command";

const SERVER = resolve(import.meta.dir, "fixtures/tester-app/server.ts");
const BUN = process.execPath;
const SPEC: AppSpec = { start: [BUN, SERVER, "--port", "{port}"], url: "http://localhost:{port}", ready: { path: "/health" } };
const dir = mkdtempSync(join(tmpdir(), "neo-aut-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (f: () => boolean, ms = 5_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return true; await Bun.sleep(50); }
  return f();
};

describe("startApp (S8.4)", () => {
  test("S8.4 startApp: {port} replaced, ready on /health, URL on 127.0.0.1", async () => {
    const r = await startApp(SPEC, dir, realAppDeps, { startTimeoutMs: 15_000, stopTimeoutMs: 5_000 });
    if (!r.ok) throw new Error(r.reason + "\n" + r.log);
    try {
      expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${r.url}/api/item`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 1, name: "item" });
    } finally { await r.stop(); }
    await expect(fetch(`${r.url}/health`)).rejects.toBeDefined();
    expect(r.log()).toContain("tester-app listening on 127.0.0.1:");
  });

  test("fake deps: {port} in argv, PORT and policy env passed, url path kept", async () => {
    let seen: { argv: string[]; env: Record<string, string>; cwd: string } | undefined;
    let ended!: (r: RunCommandResult) => void;
    const d: AppDeps = {
      spawn: (argv, o) => { seen = { argv, env: o.env, cwd: o.cwd }; o.signal.addEventListener("abort", () => ended({ exit: null, stdout: "bye", stderr: "", timedOut: false, truncated: false, durationMs: 1 })); return new Promise((r) => { ended = r; }); },
      fetch: async () => ({ status: 200 }),
      freePort: async () => 43_210,
      now: () => 0,
      sleep: async () => {},
    };
    const r = await startApp({ ...SPEC, url: "http://127.0.0.1:{port}/app" }, "/wt", d, { env: { NODE_ENV: "test" } });
    expect(r.ok).toBe(true);
    expect(seen?.argv).toEqual([BUN, SERVER, "--port", "43210"]);
    expect(seen?.env).toEqual({ NODE_ENV: "test", PORT: "43210" });
    expect(seen?.cwd).toBe("/wt");
    if (r.ok) { expect(r.url).toBe("http://127.0.0.1:43210/app"); await r.stop(); expect(r.log()).toContain("bye"); }
  });

  test("exit before ready → ok:false with log tail", async () => {
    const r = await startApp(SPEC, dir, realAppDeps, { env: { TESTER_APP_FAIL: "1" }, startTimeoutMs: 15_000 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("exited before ready");
      expect(r.log).toContain("boom before ready");
    }
  });

  test("ready timeout → ok:false", async () => {
    const r = await startApp(SPEC, dir, realAppDeps, { env: { TESTER_APP_READY_DELAY_MS: "60000" }, startTimeoutMs: 600, stopTimeoutMs: 5_000 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("not ready");
  });

  test("a spec ready timeout wins over the default", async () => {
    let t = 0;
    let ended!: (r: RunCommandResult) => void;
    const d: AppDeps = {
      spawn: (_a, o) => { o.signal.addEventListener("abort", () => ended({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 })); return new Promise((r) => { ended = r; }); },
      fetch: async () => ({ status: 503 }),
      freePort: async () => 1,
      now: () => t,
      sleep: async (ms) => { t += ms; },
    };
    const r = await startApp({ ...SPEC, ready: { path: "/health", timeoutMs: 1_000 } }, "/wt", d, { startTimeoutMs: 1_000_000, stopTimeoutMs: 0 });
    expect(r.ok).toBe(false);
    expect(t).toBeLessThan(5_000);
  });

  test("stop and abort kill the process group", async () => {
    for (const how of ["stop", "abort"] as const) {
      const pidFile = join(dir, `pid-${how}`);
      const ac = new AbortController();
      const spec: AppSpec = { ...SPEC, start: ["sh", "-c", `sleep 300 & echo $! > ${pidFile}; exec ${BUN} ${SERVER} --port {port}`] };
      const r = await startApp(spec, dir, realAppDeps, { startTimeoutMs: 15_000, stopTimeoutMs: 5_000, signal: ac.signal });
      if (!r.ok) throw new Error(r.reason + "\n" + r.log);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(alive(pid)).toBe(true);
      if (how === "stop") await r.stop(); else ac.abort();
      expect(await waitFor(() => !alive(pid))).toBe(true);
      await expect(fetch(`${r.url}/health`)).rejects.toBeDefined();
      await r.stop(); // idempotent
    }
  });

  test("an aborted signal starts nothing", async () => {
    const ac = new AbortController(); ac.abort();
    let spawned = false;
    const d: AppDeps = { ...realAppDeps, spawn: async () => { spawned = true; throw new Error("no"); } };
    const r = await startApp(SPEC, dir, d, { signal: ac.signal });
    expect(r.ok).toBe(false);
    expect(spawned).toBe(false);
  });
});
