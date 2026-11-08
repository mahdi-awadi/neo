import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCommand, type ShimResponse, type Verb } from "../src/engine/deploy-protocol";
import { composeDriver } from "../tools/deploy/shim/drivers/compose";
import { parsePromCounters } from "../tools/deploy/shim/drivers/metrics";
import type { ExecFn, SpawnFn } from "../tools/deploy/shim/exec";
import type { StatFn } from "../tools/deploy/shim/host-config";
import { runJob, type ShimDeps } from "../tools/deploy/shim/jobs";
import { runRequest } from "../tools/deploy/shim/main";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const API = `ghcr.io/acme/shop-api@${D1}`;
const WORKER = `ghcr.io/acme/shop-worker@${D2}`;
const CID = "c".repeat(12);
const WID = "d".repeat(12);

type Reply = { exit: number; stdout: string; stderr: string };
let tmp = "";
let calls: string[][] = [];
let server: ReturnType<typeof Bun.serve>;
let deps: ShimDeps;
let t = 1000;
// The fake `docker`: records every argv and answers from `handler`.
let handler: (argv: readonly string[]) => Reply;
const ok = (stdout = "", stderr = ""): Reply => ({ exit: 0, stdout, stderr });
const goodStat: StatFn = (p) => ({
  uid: 0, mode: p.endsWith(".json") ? 0o644 : p.endsWith(".env") ? 0o640 : 0o755, isDirectory: () => !p.includes("."), isFile: () => p.includes("."),
});
const METRICS = [
  "# TYPE http_requests_total counter",
  'http_requests_total{code="200",path="/a"} 90', 'http_requests_total{code="500",path="/a"} 4',
  'http_requests_total{code="200",path="/b"} 6', "http_requests_total_created 1.7e9", "other_total 5",
].join("\n");

function baseCfg(over: Record<string, unknown> = {}) {
  return {
    version: 1, host: "prod-1", env: "prod", limits: { logsMaxLines: 3 },
    projects: {
      shop: {
        driver: "compose",
        compose: { dir: "/opt/shop", files: ["compose.yaml", "/opt/shop/extra.yaml"], project: "shop", envFile: "shop.env" },
        services: {
          api: { repo: "ghcr.io/acme/shop-api", healthUrls: [`http://127.0.0.1:${server.port}/ok`, `http://127.0.0.1:${server.port}/bad`] },
          worker: { repo: "ghcr.io/acme/shop-worker" },
        },
        migrate: { service: "api", network: "shop_net", envFile: "/etc/shop/migrate.env", command: ["bin/migrate", "up"] },
        backup: { command: ["/bin/backup", "--now"], restorePointLine: "^RESTORE_POINT=(.+)$" },
        metrics: {
          url: `http://127.0.0.1:${server.port}/metrics`,
          requests: { name: "http_requests_total" }, errors: { name: "http_requests_total", labels: { code: "5.." } },
        },
        logs: { allowed: true },
        ...over,
      },
    },
  };
}

const container = (id: string, over: Record<string, unknown> = {}) => ({
  Id: id.padEnd(64, "0"), Image: `sha256:img-${id[0]}`, RestartCount: 2,
  State: { Status: "running", Health: { Status: "healthy" } }, ...over,
});
const psOne = JSON.stringify({ Service: "api", ID: CID });
const psAll = [{ Service: "api", ID: CID }, { Service: "worker", ID: WID }].map((r) => JSON.stringify(r)).join("\n");

/** The default fake: a healthy two-service project. Tests override single verbs by wrapping it. */
const healthyDocker = (argv: readonly string[]): Reply => {
  const a = argv.join(" ");
  if (a.startsWith("docker compose -p shop ps")) return ok(argv.at(-1) === "api" ? psOne : psAll);
  if (argv[1] === "inspect") return ok(JSON.stringify([container(CID), container(WID, { RestartCount: 0 })]));
  if (a.startsWith("docker image inspect sha256:img")) {
    return ok(JSON.stringify([
      { Id: `sha256:img-${CID[0]}`, RepoDigests: [API], Config: { Labels: { "org.opencontainers.image.revision": "abc123" } } },
      { Id: `sha256:img-${WID[0]}`, RepoDigests: [WORKER], Config: { Labels: null } },
    ]));
  }
  if (a === "docker version --format {{.Server.Version}}") return ok("27.3.1\n");
  return ok();
};

beforeEach(() => {
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (r) => {
      const u = new URL(r.url).pathname;
      if (u === "/metrics") return new Response(METRICS);
      return new Response("x", { status: u === "/ok" ? 200 : 503 });
    },
  });
  tmp = mkdtempSync(join(tmpdir(), "shim-compose-"));
  calls = []; t = 1000;
  handler = healthyDocker;
  const exec: ExecFn = async (argv) => { calls.push([...argv]); return handler(argv); };
  const spawnDetached: SpawnFn = () => ({ pid: process.pid });
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify(baseCfg()));
  deps = {
    cfgPath, stateDir: join(tmp, "state"), uid: 1001, exec, spawnDetached, now: () => ++t,
    drivers: {} as never, selfArgv: ["/bin/shim"], stat: goodStat,
  };
  deps.drivers = { compose: composeDriver(deps), coolify: composeDriver(deps) };
});
afterEach(() => { server.stop(true); rmSync(tmp, { recursive: true, force: true }); });

const cmd = <V extends Verb>(verb: V, req: Parameters<typeof encodeCommand<V>>[1]) => ({ SSH_ORIGINAL_COMMAND: encodeCommand(verb, req) });
const ans = (r: { stdout: string }) => JSON.parse(r.stdout) as ShimResponse<any>;
const setCfg = (over: Record<string, unknown>) => writeFileSync(deps.cfgPath, JSON.stringify(baseCfg(over)));
const call = (verb: Verb, req: Record<string, unknown>) => runRequest(cmd(verb, { opId: "r00000001", ...req } as never), deps).then(ans);

/** Starts a job verb and runs the stored job in-process, as `shim --job` would; returns the final record. */
async function job(verb: Verb, opId: string, req: Record<string, unknown>) {
  const started = ans(await runRequest(cmd(verb, { opId, ...req } as never), deps));
  expect(started.ok).toBe(true);
  await runJob(opId, deps);
  return ans(await runRequest(cmd("job", { opId: "r00000099", job: opId }), deps)).data;
}

describe("compose driver (AC 5.2.11)", () => {
  test("up writes the pin file, points current.yml at it and runs the spec argv", async () => {
    const rec = await job("up", "d001.up.1", { project: "shop", images: { api: API, worker: WORKER }, services: ["api"] });
    expect(rec.state).toBe("done");
    expect(rec.result).toEqual({ running: { api: API } });
    const pinDir = join(deps.stateDir, "pins", "shop");
    const pin = JSON.parse(readFileSync(join(pinDir, "d001.up.1.yml"), "utf8"));
    expect(pin.services).toEqual({ api: { image: API }, worker: { image: WORKER } });
    expect(lstatSync(join(pinDir, "current.yml")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(pinDir, "current.yml"))).toBe("d001.up.1.yml");
    expect(calls.find((c) => c.includes("up"))).toEqual([
      "docker", "compose", "--project-directory", "/opt/shop", "-p", "shop",
      "-f", "/opt/shop/compose.yaml", "-f", "/opt/shop/extra.yaml", "-f", join(pinDir, "d001.up.1.yml"),
      "--env-file", "/opt/shop/shop.env", "up", "-d", "--no-deps", "--no-build", "--pull", "never", "api",
    ]);
  });

  test("a later up keeps the digests of services it does not start", async () => {
    await job("up", "d001.up.1", { project: "shop", images: { api: API, worker: WORKER }, services: ["api", "worker"] });
    const API2 = `ghcr.io/acme/shop-api@sha256:${"e".repeat(64)}`;
    await job("up", "d002.up.1", { project: "shop", images: { api: API2 }, services: ["api"] });
    const pin = JSON.parse(readFileSync(join(deps.stateDir, "pins", "shop", "d002.up.1.yml"), "utf8"));
    expect(pin.services).toEqual({ api: { image: API2 }, worker: { image: WORKER } });
    expect(readlinkSync(join(deps.stateDir, "pins", "shop", "current.yml"))).toBe("d002.up.1.yml");
  });

  test("a failing compose up fails the job with its output tail", async () => {
    handler = (argv) => (argv.includes("up") ? { exit: 1, stdout: "", stderr: "no such image" } : ok());
    const rec = await job("up", "d001.up.1", { project: "shop", images: { api: API }, services: ["api"] });
    expect(rec.state).toBe("failed");
    expect(rec.exit).toBe(1);
    expect(rec.tail).toContain("no such image");
  });

  test("no env file in the config means no --env-file argument", async () => {
    setCfg({ compose: { dir: "/opt/shop", files: ["compose.yaml"], project: "shop" } });
    await job("up", "d001.up.1", { project: "shop", images: { api: API }, services: ["api"] });
    expect(calls.find((c) => c.includes("up"))).not.toContain("--env-file");
  });
});

describe("pull", () => {
  test("returns the revision label when the inspected RepoDigests hold the digest", async () => {
    handler = (argv) => (argv[1] === "image"
      ? ok(JSON.stringify([{ Id: "x", RepoDigests: [API], Config: { Labels: { "org.opencontainers.image.revision": "abc123" } } }])) : ok());
    const rec = await job("pull", "d1.pull.1", { project: "shop", images: { api: API } });
    expect(rec.state).toBe("done");
    expect(rec.result).toEqual({ pulled: { api: { image: API, revision: "abc123" } } });
    expect(calls.map((c) => c.join(" "))).toContain(`docker pull ${API}`);
  });
  test("fails when the RepoDigests lack the digest", async () => {
    handler = (argv) => (argv[1] === "image" ? ok(JSON.stringify([{ Id: "x", RepoDigests: [WORKER] }])) : ok());
    const rec = await job("pull", "d1.pull.1", { project: "shop", images: { api: API } });
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("does not hold the digest");
  });
  test("fails when docker pull fails, and stops there", async () => {
    handler = (argv) => (argv[1] === "pull" ? { exit: 1, stdout: "", stderr: "denied" } : ok());
    const rec = await job("pull", "d1.pull.1", { project: "shop", images: { api: API, worker: WORKER } });
    expect(rec.state).toBe("failed");
    expect(calls.filter((c) => c[1] === "pull").length).toBe(1);
  });
});

describe("backup", () => {
  test("returns the restore point from the first matching line", async () => {
    handler = () => ok("start\nRESTORE_POINT=rp-42\nRESTORE_POINT=rp-43\n");
    const rec = await job("backup", "d1.backup.1", { project: "shop" });
    expect(rec.state).toBe("done");
    expect(rec.result).toEqual({ restorePoint: "rp-42" });
    expect(calls[0]).toEqual(["/bin/backup", "--now"]);
  });
  test("fails without a restore point line", async () => {
    handler = () => ok("done, nothing to report\n");
    const rec = await job("backup", "d1.backup.1", { project: "shop" });
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("no restore point");
  });
  test("fails when the command exits non-zero, even with a matching line", async () => {
    handler = () => ({ exit: 3, stdout: "RESTORE_POINT=rp-1\n", stderr: "boom" });
    const rec = await job("backup", "d1.backup.1", { project: "shop" });
    expect(rec.state).toBe("failed");
    expect(rec.exit).toBe(3);
  });
});

describe("migrate", () => {
  test("runs the new image of migrate.service with its network and env file", async () => {
    handler = () => ok("migrated\n");
    const rec = await job("migrate", "d1.migrate.1", { project: "shop", images: { api: API } });
    expect(rec.state).toBe("done");
    expect(calls[0]).toEqual(["docker", "run", "--rm", "--network", "shop_net", "--env-file", "/etc/shop/migrate.env", API, "bin/migrate", "up"]);
    expect(rec.result).toEqual({ exit: 0, tail: "migrated\n" });
  });
  test("a huge migrate output is capped in result.tail and the job answer stays under the response cap", async () => {
    const big = "x".repeat(2_000_000);
    handler = () => ok(big);
    const rec = await job("migrate", "d1.migrate.1", { project: "shop", images: { api: API } });
    expect(rec.state).toBe("done");
    const result = rec.result as { exit: number; tail: string };
    expect(result.exit).toBe(0);
    expect(result.tail.length).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(rec).length).toBeLessThan(20_000);
  });
  test("a failing migration fails the job with its exit code", async () => {
    handler = () => ({ exit: 2, stdout: "", stderr: "syntax error" });
    const rec = await job("migrate", "d1.migrate.1", { project: "shop", images: { api: API } });
    expect(rec.state).toBe("failed");
    expect(rec.exit).toBe(2);
  });
});

describe("health", () => {
  test("gives state, health, restarts, digest, label, url statuses and counters", async () => {
    const a = await call("health", { project: "shop" });
    expect(a.ok).toBe(true);
    const [api, worker] = a.data.services;
    expect(api).toMatchObject({ service: "api", state: "running", health: "healthy", restarts: 2, image: API, revision: "abc123" });
    expect(api.http.map((h: any) => [h.status, h.ok])).toEqual([[200, true], [503, false]]);
    expect(worker).toMatchObject({ service: "worker", restarts: 0, image: WORKER });
    expect(worker.revision).toBeUndefined();
    expect(a.data.counters).toEqual({ requests: 100, errors: 4 });
  });
  test("a missing container is state missing; counters are left out when the metrics are unreachable", async () => {
    handler = (argv) => {
      if (argv.includes("ps")) return ok(psOne);
      if (argv[1] === "inspect") return ok(JSON.stringify([container(CID)]));
      return ok("[]");
    };
    setCfg({ metrics: { url: "http://127.0.0.1:1/metrics", requests: { name: "x" }, errors: { name: "y" } } });
    const a = await call("health", { project: "shop", services: ["api", "worker"] });
    expect(a.data.services[1]).toMatchObject({ service: "worker", state: "missing", restarts: 0 });
    expect(a.data.counters).toBeUndefined();
  });
  test("an unreachable health url is not ok and has no status", async () => {
    setCfg({ services: { api: { repo: "ghcr.io/acme/shop-api", healthUrls: ["http://127.0.0.1:1/x"] }, worker: { repo: "ghcr.io/acme/shop-worker" } } });
    const a = await call("health", { project: "shop", services: ["api"] });
    expect(a.data.services[0].http[0]).toMatchObject({ ok: false });
    expect(a.data.services[0].http[0].status).toBeUndefined();
  });
  test("only the requested services are read", async () => {
    const a = await call("health", { project: "shop", services: ["worker"] });
    expect(a.data.services.map((s: any) => s.service)).toEqual(["worker"]);
  });
  test("a docker that fails gives state unknown, never healthy", async () => {
    handler = () => ({ exit: 1, stdout: "", stderr: "down" });
    const a = await call("health", { project: "shop", services: ["api"] });
    expect(a.data.services[0].state).toBe("unknown");
    expect(a.data.services[0].health).toBeUndefined();
  });
});

describe("logs", () => {
  const lines = (n: number) => `${Array.from({ length: n }, (_, i) => `line ${i}`).join("\n")}\n`;
  const logReq = (over: Record<string, unknown>) => ({ opId: "l00000001", project: "shop", service: "api", sinceSec: 0, lines: 2, ...over });
  test("caps at logsMaxLines and says so", async () => {
    handler = (argv) => (argv[1] === "logs" ? ok(lines(3)) : healthyDocker(argv));
    const a = ans(await runRequest(cmd("logs", logReq({ sinceSec: 60, lines: 100 }) as never), deps));
    expect(a.ok).toBe(true);
    expect(a.data).toEqual({ lines: ["line 0", "line 1", "line 2"], truncated: true });
    expect(calls.find((c) => c[1] === "logs")).toEqual(["docker", "logs", "--since", "60s", "--tail", "3", CID]);
  });
  test("a request under the cap is not truncated; stderr lines are included", async () => {
    handler = (argv) => (argv[1] === "logs" ? ok("a\n", "b\n") : healthyDocker(argv));
    const a = ans(await runRequest(cmd("logs", logReq({}) as never), deps));
    expect(a.data).toEqual({ lines: ["a", "b"], truncated: false });
    expect(calls.find((c) => c[1] === "logs")).toEqual(["docker", "logs", "--tail", "2", CID]);
  });
  test("a service with no container answers not_found", async () => {
    handler = () => ok("");
    const a = ans(await runRequest(cmd("logs", logReq({}) as never), deps));
    expect(a.error?.code).toBe("not_found");
  });
  test("logs not allowed answers forbidden and runs no docker", async () => {
    setCfg({ logs: { allowed: false } });
    const a = ans(await runRequest(cmd("logs", logReq({}) as never), deps));
    expect(a.error?.code).toBe("forbidden");
    expect(calls.length).toBe(0);
  });
});

describe("status", () => {
  test("lists every configured service (missing ones as missing), docker version and free disk", async () => {
    handler = (argv) => (argv.includes("ps") ? ok(psOne) : argv[1] === "inspect" ? ok(JSON.stringify([container(CID)])) : healthyDocker(argv));
    mkdirSync(deps.stateDir, { recursive: true });
    const a = await call("status", {});
    expect(a.data.docker).toBe("27.3.1");
    expect(typeof a.data.diskFreeMb).toBe("number");
    const p = a.data.projects.shop;
    expect(p.driver).toBe("compose");
    expect(p.services.map((s: any) => [s.name, s.state])).toEqual([["api", "running"], ["worker", "missing"]]);
    expect(p).toMatchObject({ migrate: { service: "api" }, backup: true, metrics: true, logs: { allowed: true } });
  });
  test("an unreachable docker is null and services are unknown, not missing", async () => {
    handler = () => ({ exit: 1, stdout: "", stderr: "Cannot connect" });
    const a = await call("status", {});
    expect(a.data.docker).toBeNull();
    expect(a.data.projects.shop.services.map((s: any) => s.state)).toEqual(["unknown", "unknown"]);
  });
});

describe("parsePromCounters", () => {
  test("sums all series of a name; a longer name with the same prefix is not counted", () => {
    expect(parsePromCounters(METRICS, { name: "http_requests_total" })).toBe(100);
  });
  test("label values are full-match regular expressions", () => {
    expect(parsePromCounters(METRICS, { name: "http_requests_total", labels: { code: "5.." } })).toBe(4);
    expect(parsePromCounters(METRICS, { name: "http_requests_total", labels: { code: "5" } })).toBeUndefined();
  });
  test("no matching series, a missing label or a bad value is undefined, never 0", () => {
    expect(parsePromCounters(METRICS, { name: "nope" })).toBeUndefined();
    expect(parsePromCounters(METRICS, { name: "http_requests_total", labels: { zone: ".*" } })).toBeUndefined();
    expect(parsePromCounters("m NaN\nm +Inf\n", { name: "m" })).toBeUndefined();
  });
  test("handles escaped quotes, unlabelled series and timestamps", () => {
    expect(parsePromCounters('m{a="x\\"y"} 2 1700000000\nm 3\n', { name: "m" })).toBe(5);
    expect(parsePromCounters('m{a="x\\"y"} 2\n', { name: "m", labels: { a: 'x"y' } })).toBe(2);
  });
});
