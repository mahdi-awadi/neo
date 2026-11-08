import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCommand, type ShimResponse, type Verb } from "../src/engine/deploy-protocol";
import { OPS, checkCoolifySpec, coolifyConfigProblems, coolifyDriver, imageVarName } from "../tools/deploy/shim/drivers/coolify";
import { composeDriver } from "../tools/deploy/shim/drivers/compose";
import type { ExecFn, SpawnFn } from "../tools/deploy/shim/exec";
import { HOST_CONFIG_SCHEMA, type StatFn } from "../tools/deploy/shim/host-config";
import { runJob, type ShimDeps } from "../tools/deploy/shim/jobs";
import { runRequest } from "../tools/deploy/shim/main";

const FIXTURE = join(import.meta.dir, "fixtures/coolify/openapi.json");
const spec = JSON.parse(readFileSync(FIXTURE, "utf8")) as { paths: Record<string, Record<string, { operationId: string }>> };
const TOKEN = `tok-planted-${crypto.randomUUID()}`; // made at run time: a test value, never a literal secret
const APP = "appuuid1234567890abcdef";
const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const API = `ghcr.io/acme/shop-api@${D1}`;
const WORKER = `ghcr.io/acme/shop-worker@${D2}`;

type Dep = { status: string };
let tmp = "";
let t = 1000;
let server: ReturnType<typeof Bun.serve>;
let deps: ShimDeps;
let seen: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
let envs: Record<string, string> = {};
let appDeployments: Dep[] = [];
let rollout: string[] = []; // statuses the started deployment reports, one per poll; the last one repeats
let polls = 0;
let apiDown = false;

const goodStat: StatFn = (p) => ({
  uid: 0, mode: p.endsWith(".json") ? 0o644 : p.endsWith(".env") ? 0o640 : 0o755, isDirectory: () => !p.includes("."), isFile: () => p.includes("."),
});

/** Matches a request against the fixture's paths: the fake serves only operations the pinned document defines. */
function operationOf(method: string, path: string): { id: string; uuid?: string } | undefined {
  for (const [tpl, ops] of Object.entries(spec.paths)) {
    const re = new RegExp(`^${tpl.replace(/\{[^}]+\}/g, "([^/]+)")}$`);
    const m = re.exec(path);
    const op = ops[method.toLowerCase()];
    if (m && op) return { id: op.operationId, uuid: m[1] };
  }
  return undefined;
}

beforeEach(() => {
  seen = []; envs = {}; appDeployments = []; rollout = ["queued", "in_progress", "finished"]; polls = 0; apiDown = false; t = 1000;
  tmp = mkdtempSync(join(tmpdir(), "shim-coolify-"));
  writeFileSync(join(tmp, "coolify-token.env"), `${TOKEN}\n`, { mode: 0o600 });
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(r) {
      const u = new URL(r.url);
      const body = r.method === "GET" ? undefined : await r.json().catch(() => undefined);
      seen.push({ method: r.method, path: u.pathname + u.search, auth: r.headers.get("authorization"), body });
      if (apiDown) return new Response("down", { status: 503 });
      if (r.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ message: "Unauthenticated." }, { status: 401 });
      if (!u.pathname.startsWith("/api/v1")) return new Response("no", { status: 404 });
      const op = operationOf(r.method, u.pathname.slice("/api/v1".length));
      if (!op) return Response.json({ message: "not in the fixture" }, { status: 404 });
      switch (op.id) {
        case OPS.updateEnv.id: {
          const b = body as { key: string; value: string };
          if (!(b.key in envs)) return Response.json({ message: "Environment variable not found." }, { status: 404 });
          envs[b.key] = b.value;
          return Response.json({ uuid: "e1" }, { status: 201 });
        }
        case OPS.createEnv.id: {
          const b = body as { key: string; value: string };
          envs[b.key] = b.value;
          return Response.json({ uuid: "e2" }, { status: 201 });
        }
        case OPS.appDeployments.id: return Response.json(appDeployments);
        case OPS.start.id: return Response.json({ message: "Deployment request queued.", deployment_uuid: "dep0001" });
        case OPS.deployment.id: {
          const status = rollout[Math.min(polls++, rollout.length - 1)];
          return Response.json({ deployment_uuid: op.uuid, status });
        }
        default: return Response.json({ message: "unused" }, { status: 404 });
      }
    },
  });
  const cfg = {
    version: 1, host: "prod-1", env: "prod",
    projects: {
      shop: {
        driver: "coolify",
        coolify: { apiUrl: `http://127.0.0.1:${server.port}`, tokenFile: join(tmp, "coolify-token.env"), appUuid: APP, rolloutTimeoutMs: 300 },
        services: { "shop-api": { repo: "ghcr.io/acme/shop-api" }, worker: { repo: "ghcr.io/acme/shop-worker" } },
      },
    },
  };
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const exec: ExecFn = async () => ({ exit: 0, stdout: "", stderr: "" });
  const spawnDetached: SpawnFn = () => ({ pid: process.pid });
  deps = { cfgPath, stateDir: join(tmp, "state"), uid: 1001, exec, spawnDetached, now: () => ++t, drivers: {} as never, selfArgv: ["/bin/shim"], stat: goodStat };
  deps.drivers = { compose: composeDriver(deps), coolify: coolifyDriver(deps, { sleep: async () => {} }) };
});
afterEach(() => { server.stop(true); rmSync(tmp, { recursive: true, force: true }); });

const cmd = <V extends Verb>(verb: V, req: Parameters<typeof encodeCommand<V>>[1]) => ({ SSH_ORIGINAL_COMMAND: encodeCommand(verb, req) });
const ans = (r: { stdout: string }) => JSON.parse(r.stdout) as ShimResponse<any>;
async function job(opId: string, services = ["shop-api", "worker"]) {
  const started = ans(await runRequest(cmd("up", { opId, project: "shop", images: { "shop-api": API, worker: WORKER }, services }), deps));
  expect(started.ok).toBe(true);
  await runJob(opId, deps);
  return ans(await runRequest(cmd("job", { opId: "r00000099", job: opId }), deps)).data;
}
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));

describe("checkCoolifySpec", () => {
  test("the pinned fixture has every operation the driver needs", () => {
    expect(checkCoolifySpec(spec)).toEqual([]);
  });
  test("a fixture with an operation removed names the problem", () => {
    const cut = structuredClone(spec);
    delete cut.paths["/deployments/{uuid}"]?.get;
    delete cut.paths["/applications/{uuid}/envs"]?.patch;
    const problems = checkCoolifySpec(cut);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("get-deployment-by-uuid");
    expect(problems.join("\n")).toContain("update-env-by-application-uuid");
  });
  test("a document without paths is a problem", () => {
    expect(checkCoolifySpec({})).toHaveLength(1);
    expect(checkCoolifySpec(null)).toHaveLength(1);
  });
  test("--check-config problems come from each project's specFile", () => {
    const cfg = (specFile: string) => HOST_CONFIG_SCHEMA.parse({
      version: 1, host: "h", env: "prod",
      projects: { shop: { driver: "coolify", coolify: { apiUrl: "http://127.0.0.1:8000", tokenFile: "/t", appUuid: "u", specFile }, services: { api: { repo: "ghcr.io/a/b" } } } },
    });
    expect(coolifyConfigProblems(cfg("/spec.json"), () => readFileSync(FIXTURE, "utf8"))).toEqual([]);
    const cut = structuredClone(spec);
    delete cut.paths["/applications/{uuid}/start"]?.post;
    const bad = coolifyConfigProblems(cfg("/spec.json"), () => JSON.stringify(cut));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain("shop: Coolify API lacks start-application-by-uuid");
    expect(coolifyConfigProblems(cfg("/spec.json"), () => "not json")).toEqual(["shop: coolify.specFile is not readable JSON"]);
  });
});

describe("coolify driver (AC 5.2.12)", () => {
  test("image variable names are upper case with - as _", () => {
    expect(imageVarName("NEO_IMAGE_{SERVICE}", "shop-api")).toBe("NEO_IMAGE_SHOP_API");
  });

  test("apply sets one variable per service, starts the rollout and polls it to success", async () => {
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("done");
    expect(rec.result).toEqual({ running: { "shop-api": API, worker: WORKER }, deployment: "dep0001" });
    expect(envs).toEqual({ NEO_IMAGE_SHOP_API: API, NEO_IMAGE_WORKER: WORKER });
    const order = seen.map((s) => `${s.method} ${s.path.split("?")[0]}`);
    expect(order).toEqual([
      `GET /api/v1/deployments/applications/${APP}`, // the request's busy check
      `GET /api/v1/deployments/applications/${APP}`, // the job's own check
      `PATCH /api/v1/applications/${APP}/envs`, `POST /api/v1/applications/${APP}/envs`,
      `PATCH /api/v1/applications/${APP}/envs`, `POST /api/v1/applications/${APP}/envs`,
      `POST /api/v1/applications/${APP}/start`,
      "GET /api/v1/deployments/dep0001", "GET /api/v1/deployments/dep0001", "GET /api/v1/deployments/dep0001",
    ]);
    expect(seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("an existing variable is updated in place and not created again", async () => {
    envs = { NEO_IMAGE_SHOP_API: "old", NEO_IMAGE_WORKER: "old" };
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("done");
    expect(seen.filter((s) => s.method === "POST" && s.path.endsWith("/envs"))).toHaveLength(0);
    expect(envs.NEO_IMAGE_SHOP_API).toBe(API);
  });

  test("only the started services get a variable", async () => {
    await job("d001.up.1", ["worker"]);
    expect(Object.keys(envs)).toEqual(["NEO_IMAGE_WORKER"]);
  });

  test("a failed rollout fails the job", async () => {
    rollout = ["in_progress", "failed"];
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("failed");
  });

  test("a rollout that never ends times out", async () => {
    rollout = ["in_progress"];
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("did not end in time");
  });

  test("a rollout already running answers busy before any job starts, and changes nothing", async () => {
    appDeployments = [{ status: "finished" }, { status: "in_progress" }];
    const r = ans(await runRequest(cmd("up", { opId: "d001.up.1", project: "shop", images: { "shop-api": API, worker: WORKER }, services: ["shop-api", "worker"] }), deps));
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("busy");
    expect(existsSync(join(deps.stateDir, "jobs", "d001.up.1.json"))).toBe(false);
    expect(envs).toEqual({});
    expect(seen.some((s) => s.method !== "GET")).toBe(false);
    const p = HOST_CONFIG_SCHEMA.parse(JSON.parse(readFileSync(deps.cfgPath, "utf8"))).projects.shop as never;
    expect(await deps.drivers.coolify.busy(p)).toBe(true);
    // The driver still refuses a rollout that started between the check and the job (a race).
    const out = await deps.drivers.coolify.apply(p, { "shop-api": API }, ["shop-api"], { opId: "d001.up.2", stateDir: deps.stateDir, exec: deps.exec, now: deps.now });
    expect(out).toMatchObject({ ok: false, exit: 75, result: { code: "busy" } });
    appDeployments = [{ status: "finished" }];
    expect(await deps.drivers.coolify.busy(p)).toBe(false);
  });

  test("the same op id after a rollout started elsewhere returns its stored record, not busy", async () => {
    const first = ans(await runRequest(cmd("up", { opId: "d001.up.3", project: "shop", images: { "shop-api": API, worker: WORKER }, services: ["shop-api", "worker"] }), deps));
    expect(first.ok).toBe(true);
    appDeployments = [{ status: "in_progress" }];
    const again = ans(await runRequest(cmd("up", { opId: "d001.up.3", project: "shop", images: { "shop-api": API, worker: WORKER }, services: ["shop-api", "worker"] }), deps));
    expect(again.ok).toBe(true);
  });

  test("the request timeout comes from the host config", async () => {
    const cfg = JSON.parse(readFileSync(deps.cfgPath, "utf8"));
    cfg.projects.shop.coolify.requestTimeoutMs = 25;
    expect(HOST_CONFIG_SCHEMA.parse(cfg).projects.shop?.coolify?.requestTimeoutMs).toBe(25);
    expect(HOST_CONFIG_SCHEMA.parse(JSON.parse(readFileSync(deps.cfgPath, "utf8"))).projects.shop?.coolify?.requestTimeoutMs).toBe(10_000);
    // A server that never answers is cut at the configured value.
    const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    cfg.projects.shop.coolify.apiUrl = `http://127.0.0.1:${slow.port}`;
    const p2 = HOST_CONFIG_SCHEMA.parse(cfg).projects.shop as never;
    const t0 = Date.now();
    await expect(coolifyDriver(deps).busy(p2)).rejects.toThrow();
    slow.stop(true);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("a deployment list shaped as { deployments } is read too", async () => {
    const drv = coolifyDriver(deps, { fetch: (async () => Response.json({ count: 1, deployments: [{ status: "queued" }] })) as never });
    const p = HOST_CONFIG_SCHEMA.parse(JSON.parse(readFileSync(deps.cfgPath, "utf8"))).projects.shop as never;
    expect(await drv.busy(p)).toBe(true);
  });

  test("an API that is down fails the job without the token anywhere", async () => {
    apiDown = true;
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("503");
    expect(JSON.stringify(rec)).not.toContain(TOKEN);
  });

  test("a wrong token fails with the status only", async () => {
    writeFileSync(join(tmp, "coolify-token.env"), "wrong-token-VALUE\n");
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("failed");
    expect(rec.tail).toContain("401");
    expect(JSON.stringify(rec)).not.toContain("wrong-token-VALUE");
  });

  test("a missing token file fails closed before any call", async () => {
    rmSync(join(tmp, "coolify-token.env"));
    const rec = await job("d001.up.1");
    expect(rec.state).toBe("failed");
    expect(rec.tail).toBe("coolify token file is not readable");
    expect(seen).toHaveLength(0);
  });

  test("the token is in no answer, no job record and no state file (ops log included)", async () => {
    await job("d001.up.1");
    rollout = ["failed"];
    await job("d002.up.1");
    apiDown = true;
    await job("d003.up.1");
    const files = filesUnder(deps.stateDir);
    expect(files.some((f) => f.includes("ops"))).toBe(true);
    for (const f of files) expect(readFileSync(f, "utf8")).not.toContain(TOKEN);
  });
});
