import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCommand, type ErrorCode, type ShimResponse, type Verb } from "../src/engine/deploy-protocol";
import type { Driver, JobOutcome } from "../tools/deploy/shim/drivers/driver";
import type { ExecFn, SpawnFn } from "../tools/deploy/shim/exec";
import { realExec, realSpawnDetached, scopedArgv } from "../tools/deploy/shim/exec";
import { checkConfig, type StatFn } from "../tools/deploy/shim/host-config";
import { runJob, type ShimDeps } from "../tools/deploy/shim/jobs";
import { appendOps, opsRange, readOps } from "../tools/deploy/shim/ops-log";
import { acquireLock } from "../tools/deploy/shim/lock";
import { runRequest } from "../tools/deploy/shim/main";
import { jobRunners } from "../tools/deploy/shim/verbs";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMG = `ghcr.io/acme/shop-api@${DIGEST}`;
const baseCfg = () => ({
  version: 1, host: "prod-1", env: "prod",
  limits: { jobTailChars: 20, opsLogMaxBytes: 400, opsLogKeep: 3 },
  projects: {
    shop: {
      driver: "compose", compose: { dir: "/opt/shop", files: ["compose.yaml"], project: "shop" },
      services: { api: { repo: "ghcr.io/acme/shop-api" }, worker: { repo: "ghcr.io/acme/shop-worker" } },
      backup: { command: ["/bin/backup"], restorePointLine: "^RP=(.+)$" }, logs: { allowed: false },
    },
    blog: {
      driver: "compose", compose: { dir: "/opt/blog", files: ["compose.yaml"], project: "blog" },
      services: { web: { repo: "ghcr.io/acme/blog-web" } },
    },
  },
});

let tmp = "";
let execCalls = 0;
let spawned: Array<{ argv: readonly string[]; logFile: string }> = [];
let cfgPath = "";
let t = 1000;
// Root owns the config (0644); every compose path is root's, 0755 for directories and 0644 for files.
const goodStat: StatFn = (p) => ({
  uid: 0, mode: p.endsWith(".json") ? 0o644 : 0o755, isDirectory: () => !p.includes("."), isFile: () => p.includes("."),
});
const fakeDriver: Driver = { running: async () => [], busy: async () => false, apply: async () => ({ ok: true, exit: 0 }) };
let deps: ShimDeps;

const writeCfg = (c: unknown) => writeFileSync(cfgPath, JSON.stringify(c));
const cmd = <V extends Verb>(verb: V, req: Parameters<typeof encodeCommand<V>>[1]) => ({ SSH_ORIGINAL_COMMAND: encodeCommand(verb, req) });
const ans = (r: { stdout: string }) => JSON.parse(r.stdout) as ShimResponse;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "shim-"));
  cfgPath = join(tmp, "config.json");
  writeCfg(baseCfg());
  execCalls = 0; spawned = []; t = 1000;
  const exec: ExecFn = async () => { execCalls++; return { exit: 0, stdout: "", stderr: "" }; };
  const spawnDetached: SpawnFn = (argv, o) => { spawned.push({ argv, logFile: o.logFile }); return { pid: process.pid }; };
  deps = {
    cfgPath, stateDir: join(tmp, "state"), uid: 1001, exec, spawnDetached, now: () => ++t,
    drivers: { compose: fakeDriver, coolify: fakeDriver }, selfArgv: ["/bin/shim"], stat: goodStat,
  };
  jobRunners.backup = async (): Promise<JobOutcome> => ({ ok: true, exit: 0, result: { restorePoint: "rp1" }, tail: "x".repeat(50) });
  jobRunners.pull = async (): Promise<JobOutcome> => ({ ok: true, exit: 0 });
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); delete jobRunners.backup; delete jobRunners.pull; });

describe("request mode refusals (AC 5.2.5)", () => {
  const bad = [undefined, "", "neo-deploy/1 version", "neo-deploy/2 version e30", "neo-deploy/1 rm e30",
    "neo-deploy/1 version !!!", "--job d1.pull.1", "neo-deploy/1 version e30 extra", "a".repeat(40_000)];
  test.each(bad.map((b) => [String(b).slice(0, 30), b]))("refuses %s with exit 64, one JSON line, no exec", async (_n, b) => {
    const r = await runRequest({ SSH_ORIGINAL_COMMAND: b as string | undefined }, deps);
    expect(r.exit).toBe(64);
    expect(r.stdout.includes("\n")).toBe(false);
    const a = ans(r);
    expect(a.ok).toBe(false);
    expect(a.error?.code).toBe("bad_request");
    expect(execCalls).toBe(0);
    expect(spawned.length).toBe(0);
  });
  test("a strict-schema violation echoes no hostile text and keeps the op id", async () => {
    const payload = Buffer.from(JSON.stringify({ opId: "r12345678", evil: "$(reboot)" })).toString("base64url");
    const r = await runRequest({ SSH_ORIGINAL_COMMAND: `neo-deploy/1 version ${payload}` }, deps);
    expect(ans(r).opId).toBe("r12345678");
    expect(r.stdout).not.toContain("reboot");
  });
  test("a job op id inside the command text never reaches job mode", async () => {
    const r = await runRequest({ SSH_ORIGINAL_COMMAND: "neo-deploy/1 version e30 --job d1.pull.1" }, deps);
    expect(r.exit).toBe(64);
    expect(spawned.length).toBe(0);
  });
});

describe("uid and config checks (AC 5.2.6)", () => {
  test("uid 0 is refused", async () => {
    const r = await runRequest(cmd("version", { opId: "r00000001" }), { ...deps, uid: 0 });
    expect(r.exit).toBe(78);
    expect(ans(r).error?.code).toBe("config");
  });
  test.each([
    ["owned by another user", { uid: 1001, mode: 0o644 }],
    ["group-writable", { uid: 0, mode: 0o664 }],
    ["world-writable", { uid: 0, mode: 0o666 }],
  ])("a config that is %s is refused", async (_n, st) => {
    const stat: StatFn = () => ({ ...st, isDirectory: () => false, isFile: () => true });
    expect(checkConfig(cfgPath, { uid: 1001, stat }).ok).toBe(false);
    const r = await runRequest(cmd("version", { opId: "r00000001" }), { ...deps, stat });
    expect(ans(r).error?.code).toBe("config");
  });
  test("a missing config is refused; a good one passes", () => {
    expect(checkConfig(join(tmp, "nope.json"), { uid: 1001, stat: () => undefined }).ok).toBe(false);
    expect(checkConfig(cfgPath, { uid: 1001, stat: goodStat }).ok).toBe(true);
  });
  test("check-config rules: bad name, tagged repo, shell-string command, bad regex, open env file, writable dir", () => {
    const c = baseCfg() as any;
    c.projects["Bad Name"] = c.projects.blog;
    c.projects.shop.services.api.repo = "ghcr.io/acme/shop-api:latest";
    c.projects.shop.backup = { command: "tar cf x", restorePointLine: "(" };
    writeCfg(c);
    const res = checkConfig(cfgPath, { uid: 1001, stat: goodStat });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problems.length).toBeGreaterThanOrEqual(3);

    const c2 = baseCfg() as any;
    c2.projects.shop.compose.envFile = "shop.env";
    writeCfg(c2);
    const open: StatFn = (p) => ({ ...goodStat(p)!, mode: p.endsWith("shop.env") ? 0o644 : goodStat(p)!.mode });
    const r2 = checkConfig(cfgPath, { uid: 1001, stat: open });
    expect(!r2.ok && r2.problems.some((p) => p.includes("world-readable"))).toBe(true);

    writeCfg(baseCfg());
    const writable: StatFn = (p) => ({ ...goodStat(p)!, mode: p === "/opt/blog" ? 0o775 : goodStat(p)!.mode });
    const r3 = checkConfig(cfgPath, { uid: 1001, stat: writable });
    expect(!r3.ok && r3.problems.some((p) => p.includes("compose.dir"))).toBe(true);
  });
});

describe("host-side validation (AC 5.2.7)", () => {
  const cases: Array<[string, () => ReturnType<typeof runRequest>, ErrorCode]> = [
    ["unknown project", () => runRequest(cmd("backup", { opId: "d1.backup.1", project: "nope" }), deps), "unknown_project"],
    ["unconfigured service", () => runRequest(cmd("pull", { opId: "d1.pull.1", project: "shop", images: { cron: IMG } }), deps), "unknown_service"],
    ["image of another repo", () => runRequest(cmd("pull", { opId: "d1.pull.2", project: "shop", images: { worker: IMG } }), deps), "repo_mismatch"],
    ["logs not allowed", () => runRequest(cmd("logs", { opId: "l12345678", project: "shop", service: "api", sinceSec: 5, lines: 5 }), deps), "forbidden"],
    ["no migrate configured", () => runRequest(cmd("migrate", { opId: "d1.migrate.1", project: "shop", images: { api: IMG } }), deps), "forbidden"],
    ["no backup configured", () => runRequest(cmd("backup", { opId: "d1.backup.9", project: "blog" }), deps), "forbidden"],
    ["up starts a service without an image", () => runRequest(cmd("up", { opId: "d10.up.2", project: "shop", images: { api: IMG }, services: ["worker"] }), deps), "bad_request"],
  ];
  test.each(cases)("%s is refused and nothing runs", async (_n, run, code) => {
    const r = await run();
    expect(ans(r).error?.code).toBe(code);
    expect(r.exit).not.toBe(0);
    expect(execCalls).toBe(0);
    expect(spawned.length).toBe(0);
  });
});

describe("host jobs (AC 5.2.8)", () => {
  const backup = (id: string, project = "shop") => cmd("backup", { opId: id, project });
  test("a job verb stores the request, spawns --job detached and answers running", async () => {
    const r = await runRequest(backup("d1.backup.1"), deps);
    expect(r.exit).toBe(0);
    expect(ans(r).data).toMatchObject({ state: "running", opId: "d1.backup.1" });
    expect(existsSync(join(deps.stateDir, "jobs", "d1.backup.1.req.json"))).toBe(true);
    expect(spawned.length).toBe(1);
    expect(spawned[0]!.argv.slice(-2)).toEqual(["--job", "d1.backup.1"]);
    expect(spawned[0]!.logFile).toBe(join(deps.stateDir, "jobs", "d1.backup.1.log"));
    expect(execCalls).toBe(0);
  });
  test("the same op id again returns the stored record and spawns nothing", async () => {
    await runRequest(backup("d1.backup.1"), deps);
    const again = await runRequest(backup("d1.backup.1"), deps);
    expect(ans(again).data).toMatchObject({ state: "running" });
    expect(spawned.length).toBe(1);
  });
  test("job verb: running, done (capped tail), unknown", async () => {
    await runRequest(backup("d1.backup.1"), deps);
    const running = await runRequest(cmd("job", { opId: "r00000001", job: "d1.backup.1" }), deps);
    expect((ans(running).data as any).state).toBe("running");
    await runJob("d1.backup.1", deps);
    const done = ans(await runRequest(cmd("job", { opId: "r00000002", job: "d1.backup.1" }), deps)).data as any;
    expect(done).toMatchObject({ state: "done", exit: 0, result: { restorePoint: "rp1" } });
    expect(done.tail.length).toBe(20); // jobTailChars
    const unknown = ans(await runRequest(cmd("job", { opId: "r00000003", job: "d9.nothing.1" }), deps)).data as any;
    expect(unknown.state).toBe("unknown");
  });
  test("a failing or crashing runner writes a failed record and frees the lock", async () => {
    jobRunners.backup = async () => ({ ok: false, exit: 3, tail: "no restore point" });
    await runRequest(backup("d1.backup.1"), deps);
    await runJob("d1.backup.1", deps);
    const rec = ans(await runRequest(cmd("job", { opId: "r00000001", job: "d1.backup.1" }), deps)).data as any;
    expect(rec).toMatchObject({ state: "failed", exit: 3, tail: "no restore point" });
    jobRunners.backup = async () => { throw new Error("boom"); };
    await runRequest(backup("d1.backup.2"), deps);
    await runJob("d1.backup.2", deps);
    const rec2 = ans(await runRequest(cmd("job", { opId: "r00000002", job: "d1.backup.2" }), deps)).data as any;
    expect(rec2.state).toBe("failed");
    expect(readdirSync(join(deps.stateDir, "locks"))).toEqual([]);
  });
  test("a running record whose process is gone is reported failed", async () => {
    deps.spawnDetached = () => ({ pid: 2_147_483_000 });
    await runRequest(backup("d1.backup.1"), deps);
    const rec = ans(await runRequest(cmd("job", { opId: "r00000001", job: "d1.backup.1" }), deps)).data as any;
    expect(rec.state).toBe("failed");
  });
  test("a job process outlives the caller (real detached spawn)", async () => {
    const out = join(tmp, "out.txt");
    const release = join(tmp, "release");
    const { pid } = realSpawnDetached(["/bin/sh", "-c", `
      left=100
      while [ ! -f "$1" ] && [ "$left" -gt 0 ]; do sleep 0.05; left=$((left-1)); done
      [ -f "$1" ] && echo done > "$2"
    `, "fixture", release, out], { logFile: join(tmp, "job.log") });
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(out)).toBe(false);
    writeFileSync(release, "continue");
    await waitForObservation("detached job output", () => existsSync(out) && readFileSync(out, "utf8").length > 0);
    expect(readFileSync(out, "utf8")).toBe("done\n");
  });
  test("a job runs in a user-manager scope when there is one (survives KillUserProcesses), else unchanged", () => {
    expect(scopedArgv(["/bin/shim", "--job", "d1.up.1"], { systemdRun: "/usr/bin/systemd-run" }))
      .toEqual(["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect", "--", "/bin/shim", "--job", "d1.up.1"]);
    expect(scopedArgv(["/bin/shim", "--job", "d1.up.1"], {})).toEqual(["/bin/shim", "--job", "d1.up.1"]);
  });
  test("realExec runs an argv with no shell", async () => {
    const r = await realExec(["/bin/echo", "$(id)", ";", "x"]);
    expect(r).toEqual({ exit: 0, stdout: "$(id) ; x\n", stderr: "" });
    expect((await realExec(["/nonexistent-bin"])).exit).toBe(127);
  });
});

describe("lock (AC 5.2.9)", () => {
  test("two job verbs for one project: the second is busy; another project proceeds", async () => {
    const a = await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    expect(a.exit).toBe(0);
    const b = await runRequest(cmd("pull", { opId: "d2.pull.1", project: "shop", images: { api: IMG } }), deps);
    expect(ans(b).error?.code).toBe("busy");
    expect(spawned.length).toBe(1);
    const c = await runRequest(cmd("pull", { opId: "d3.pull.1", project: "blog", images: { web: `ghcr.io/acme/blog-web@${DIGEST}` } }), deps);
    expect(c.exit).toBe(0);
    expect(spawned.length).toBe(2);
    await runJob("d1.backup.1", deps);
    const d2 = await runRequest(cmd("pull", { opId: "d2.pull.1", project: "shop", images: { api: IMG } }), deps);
    expect(d2.exit).toBe(0);
  });
  test("a lock held by a dead process is replaced", async () => {
    mkdirSync(join(deps.stateDir, "locks"), { recursive: true });
    writeFileSync(join(deps.stateDir, "locks", "shop.lock"), JSON.stringify({ opId: "old", pid: 2_147_483_000 }));
    expect((await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps)).exit).toBe(0);
  });
});

describe("ops log (AC 5.2.10)", () => {
  test("one line per call, including refusals", async () => {
    await runRequest(cmd("version", { opId: "r00000001" }), deps);
    await runRequest({ SSH_ORIGINAL_COMMAND: "junk" }, deps);
    await runRequest(cmd("backup", { opId: "d1.backup.1", project: "nope" }), deps);
    const lines = readFileSync(join(deps.stateDir, "ops.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.ok)).toEqual([true, false, false]);
    expect(lines[2]).toMatchObject({ opId: "d1.backup.1", verb: "backup", project: "nope", error: "unknown_project" });
    expect(JSON.stringify(lines)).not.toContain("junk");
  });
  test("rotation at the cap keeps opsLogKeep files", () => {
    for (let i = 0; i < 40; i++) appendOps(tmp, { at: i, opId: `d${i}.backup.1`, verb: "backup", ok: true }, { opsLogMaxBytes: 300, opsLogKeep: 3 });
    const files = readdirSync(tmp).filter((f) => f.startsWith("ops.jsonl")).sort();
    expect(files).toEqual(["ops.jsonl", "ops.jsonl.1", "ops.jsonl.2"]);
    expect(readOps(tmp, 3, 5, ["backup"]).map((e) => e.at)).toEqual([39, 38, 37, 36, 35]);
  });
  test("keep 1 truncates instead of archiving", () => {
    for (let i = 0; i < 20; i++) appendOps(tmp, { at: i, opId: `d${i}.backup.1`, verb: "backup", ok: true }, { opsLogMaxBytes: 200, opsLogKeep: 1 });
    expect(readdirSync(tmp).filter((f) => f.startsWith("ops.jsonl"))).toEqual(["ops.jsonl"]);
  });
  test("status.ops returns the newest 50 job and logs entries only", async () => {
    for (let i = 0; i < 120; i++) appendOps(deps.stateDir, { at: i, opId: `d${i}.backup.1`, verb: i % 2 ? "backup" : "version", ok: true }, { opsLogMaxBytes: 1e9, opsLogKeep: 3 });
    const a = ans(await runRequest(cmd("status", { opId: "r00000001" }), deps)).data as any;
    expect(a.ops.length).toBe(50);
    expect(a.ops[0].at).toBe(119);
    expect(a.ops.every((o: any) => o.verb === "backup")).toBe(true);
    expect(a).toMatchObject({ host: "prod-1", env: "prod", locks: [], jobs: [] });
    expect(Object.keys(a.projects)).toEqual(["shop", "blog"]);
  });
  test("an unwritable state dir never turns an answer into a crash", async () => {
    writeFileSync(join(tmp, "file"), "x");
    chmodSync(join(tmp, "file"), 0o600);
    const r = await runRequest(cmd("version", { opId: "r00000001" }), { ...deps, stateDir: join(tmp, "file", "sub") });
    expect(r.exit).toBe(0);
  });
});

describe("review fixes (finding 17)", () => {
  test.each(["constructor"])("a project named %s is unknown, not a crash", async (name) => {
    const r = await runRequest(cmd("backup", { opId: "d1.backup.1", project: name }), deps);
    expect(r.exit).not.toBe(0);
    expect(ans(r).error?.code).toBe("unknown_project");
    expect(spawned.length).toBe(0);
    const s = await runRequest(cmd("status", { opId: "r00000001", project: name }), deps);
    expect(ans(s).error?.code).toBe("unknown_project");
  });

  test("the job record exists before the process starts", async () => {
    let seenAtSpawn: unknown;
    deps.spawnDetached = (_argv, o) => {
      seenAtSpawn = JSON.parse(readFileSync(join(o.logFile, "..", "d1.backup.1.json"), "utf8"));
      return { pid: process.pid };
    };
    await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    expect(seenAtSpawn).toMatchObject({ opId: "d1.backup.1", state: "running" });
    const after = JSON.parse(readFileSync(join(deps.stateDir, "jobs", "d1.backup.1.json"), "utf8"));
    expect(after.pid).toBe(process.pid);
  });

  test("a spawn that throws leaves a failed record, frees the lock and answers an error", async () => {
    deps.spawnDetached = () => { throw new Error("no fork"); };
    const r = await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    expect(ans(r).ok).toBe(false);
    const rec = JSON.parse(readFileSync(join(deps.stateDir, "jobs", "d1.backup.1.json"), "utf8"));
    expect(rec.state).toBe("failed");
    expect(readdirSync(join(deps.stateDir, "locks"))).toEqual([]);
  });

  test("an op id that ends in .req is refused (it would name another job's request file)", async () => {
    await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    const reqFile = join(deps.stateDir, "jobs", "d1.backup.1.req.json");
    const before = readFileSync(reqFile, "utf8");
    const raw = (verb: string, body: object) => ({ SSH_ORIGINAL_COMMAND: `neo-deploy/1 ${verb} ${Buffer.from(JSON.stringify(body)).toString("base64url")}` });
    const res = [
      await runRequest(raw("job", { opId: "r00000002", job: "d1.backup.1.req" }), deps),
      await runRequest(raw("backup", { opId: "d1.backup.1.req", project: "shop" }), deps),
    ];
    for (const r of res) expect(ans(r).error?.code).toBe("bad_request");
    expect(readFileSync(reqFile, "utf8")).toBe(before);
  });

  test("a stale lock is broken by rename-claim; a live lock put in its place meanwhile is kept", () => {
    const locks = join(deps.stateDir, "locks");
    mkdirSync(locks, { recursive: true });
    const lock = join(locks, "shop.lock");
    writeFileSync(lock, JSON.stringify({ opId: "old", pid: 2_147_483_000 }));
    // Between judging the dead holder stale and claiming it, another caller replaces it with a live lock.
    const taken = acquireLock(deps.stateDir, "shop", "d1.backup.1", 1, () => {
      writeFileSync(lock, JSON.stringify({ opId: "other-live", pid: process.pid }));
    });
    expect(taken).toBe(false);
    expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual({ opId: "other-live", pid: process.pid });
    expect(readdirSync(locks)).toEqual(["shop.lock"]);
    // An undisturbed stale lock is replaced and leaves no claim file behind.
    writeFileSync(lock, JSON.stringify({ opId: "old", pid: 2_147_483_000 }));
    expect(acquireLock(deps.stateDir, "shop", "d1.backup.2", 1)).toBe(true);
    expect(readdirSync(locks)).toEqual(["shop.lock"]);
    expect(JSON.parse(readFileSync(lock, "utf8")).opId).toBe("d1.backup.2");
  });
});

describe("ops log sequence (finding 8)", () => {
  const lim = { opsLogMaxBytes: 300, opsLogKeep: 3 };
  test("seq rises by one per line across rotation and a status answer carries it", async () => {
    for (let i = 0; i < 30; i++) appendOps(tmp, { at: i, opId: `d${i}.backup.1`, verb: "backup", ok: true }, lim);
    expect(readOps(tmp, 3, 5, ["backup"]).map((e) => e.seq)).toEqual([30, 29, 28, 27, 26]);
    const r = opsRange(tmp, 3);
    expect(r.head).toBe(30);
    expect(r.floor).toBeGreaterThan(1); // old lines were rotated away
    expect(r.floor).toBeLessThanOrEqual(30);
  });
  test("two writers never share a seq", async () => {
    const seqs = new Set<number>();
    await Promise.all(Array.from({ length: 4 }, async (_, w) => {
      for (let i = 0; i < 10; i++) appendOps(tmp, { at: i, opId: `w${w}.backup.${i}`, verb: "backup", ok: true }, { opsLogMaxBytes: 1e6, opsLogKeep: 3 });
    }));
    for (const e of readOps(tmp, 3, 100, ["backup"])) seqs.add(e.seq);
    expect(seqs.size).toBe(40);
  });
  test("status gives seq, head, floor and cut; a replayed job op id logs a distinct line", async () => {
    await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    await runRequest(cmd("backup", { opId: "d1.backup.1", project: "shop" }), deps);
    const st = ans(await runRequest(cmd("status", { opId: "r00000001" }), deps)).data as any;
    expect(st.ops.map((o: any) => [o.seq, o.replay === true])).toEqual([[2, true], [1, false]]);
    expect(st.opsHead).toBe(2);
    expect(st.opsFloor).toBe(1);
    expect(st.opsCut).toBe(false);
  });
  test("opsCut is true when more job lines exist than the window holds", async () => {
    for (let i = 0; i < 52; i++) appendOps(deps.stateDir, { at: i, opId: `d${i}.backup.1`, verb: "backup", ok: true }, { opsLogMaxBytes: 1e6, opsLogKeep: 3 });
    const st = ans(await runRequest(cmd("status", { opId: "r00000001" }), deps)).data as any;
    expect(st.ops.length).toBe(50);
    expect(st.opsCut).toBe(true);
    expect(st.opsHead).toBe(52);
  });
});
