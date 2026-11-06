// WCCA W2 T29 (AC 2.8.9 wiring, 2.11.2 boot): source checks on the daemon, in the style of the console source
// tests. The full daemon is never started; these read the file and check what is wired and where.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const telegram = readFileSync(new URL("../src/frontends/telegram.ts", import.meta.url), "utf8");

describe("daemon W2 wiring", () => {
  test("the incident tick is created once with the engine's deps", () => {
    expect(daemon.match(/createIncidentTick\(/g)?.length).toBe(1);
    const call = daemon.slice(daemon.indexOf("createIncidentTick("));
    const args = call.slice(0, call.indexOf("});") + 3);
    for (const k of ["ledger", "cfg: () => cfg", "run: runCommand", "neoFolder", "workRoot: cfg.workRoot", "now: Date.now", "notes"]) {
      expect(args).toContain(k);
    }
  });

  test("the heartbeat has an incidents step that calls the tick, before the scheduler", () => {
    const step = daemon.indexOf('["incidents", () => incidentTick()]');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(daemon.indexOf('["scheduler"'));
    expect(daemon.match(/\["incidents"/g)?.length).toBe(1);
  });

  test("setBisectGuard is called once, only under cfg.bisect.guard, and a refusal is recorded", () => {
    expect(daemon.match(/setBisectGuard\(/g)?.length).toBe(1);
    const at = daemon.indexOf("setBisectGuard(");
    expect(daemon.slice(Math.max(0, at - 120), at)).toMatch(/if \(cfg\.bisect\??\.guard\)/);
    const call = daemon.slice(at, at + 400);
    expect(call).toContain("enabled: true");
    expect(call).toContain("oracleMaxBytes: cfg.bisect.oracleMaxBytes");
    expect(call).toContain('ledger.recordEvent("bisect_refused"');
    expect(call).toContain("folder: cwd");
    expect(call).toContain("finding");
  });

  test("configureLoopBuiltins is called once, with the todo queue, ledger and cfg", () => {
    expect(daemon.match(/configureLoopBuiltins\(\{/g)?.length).toBe(1);
    expect(daemon).toMatch(/configureLoopBuiltins\(\{ cfg: \(\) => cfg, ledger, now: Date\.now, todo, trace \}\)/);
  });

  test("Telegram commands get the admin check, so /incidents and /incident refuse a non-admin", () => {
    expect(telegram).toContain("isAdmin: (id) => admin.isAdmin(id)");
  });
});
