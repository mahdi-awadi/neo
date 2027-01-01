// The sharded test check (GitHub #18): every test file runs once, or the check fails.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCoverage, listTests, readShardCfg, runShards, splitTests } from "../tools/test-shards";

const suite = (file: string, tests = 1, failures = 0) => `<testsuite name="${file}" file="${file}" tests="${tests}" failures="${failures}"></testsuite>`;
const report = (...s: string[]) => `<?xml version="1.0"?><testsuites name="bun test">${s.join("")}</testsuites>`;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "neo-shards-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("the inventory is the list that Bun itself finds: hidden files, links and any letter case too", async () => {
  const body = 'import { test } from "bun:test"; test("t", () => {});';
  const root = project({ "tests/a.test.ts": body, "tests/.dot.test.ts": body, "tests/Up.TEST.ts": body, "tests/sub/b_spec.tsx": body, "tests/helper.ts": "", "other/linked.ts": body, "bunfig.toml": '[test]\nroot = "tests"\n' });
  symlinkSync(join(root, "other", "linked.ts"), join(root, "tests", "link.test.ts"));
  const r = Bun.spawnSync([process.execPath, "test", "--reporter=junit", "--reporter-outfile=r.xml"], { cwd: root });
  expect(r.exitCode).toBe(0);
  const ran = [...new Set([...readFileSync(join(root, "r.xml"), "utf8").matchAll(/ file="([^"]+)"/g)].map((m) => m[1]!))].sort();
  expect(ran).toHaveLength(5);
  expect(listTests(root)).toEqual(ran);
  const lines: string[] = [];
  expect(await runShards({ root, cfg: { lanes: 2, alone: [] }, out: (l) => lines.push(l) })).toBe(0);
  expect(lines.at(-1)).toBe("tests: 5 files, 5 ran, 0 failed");
});

test("every file lands in exactly one batch, and a new file needs no list", () => {
  const files = ["tests/a.test.ts", "tests/b.test.ts", "tests/c-browser.test.ts", "tests/d.e2e.test.ts", "tests/new.test.ts"];
  const batches = splitTests(files, ["tests/*browser*.test.ts", "tests/*.e2e.test.ts"], 2);
  expect(batches).toEqual([["tests/c-browser.test.ts"], ["tests/d.e2e.test.ts"], ["tests/a.test.ts", "tests/b.test.ts"], ["tests/new.test.ts"]]);
});

test("the files that run alone keep the order of the list, so the longest can start first; no batch is empty", () => {
  expect(splitTests(["tests/a.e2e.test.ts", "tests/b.e2e.test.ts", "tests/c.e2e.test.ts"], ["tests/c.*", "tests/*.e2e.test.ts"], 2)).toEqual([["tests/c.e2e.test.ts"], ["tests/a.e2e.test.ts"], ["tests/b.e2e.test.ts"]]);
  expect(splitTests(["tests/a.test.ts"], [], 2)).toEqual([["tests/a.test.ts"]]);
  expect(splitTests([], [], 2)).toEqual([]);
});

test("a file without a result is missing; a batch without a report misses all its files", () => {
  const a = report(suite("tests/a.test.ts"));
  expect(checkCoverage(["tests/a.test.ts", "tests/b.test.ts"], [a, undefined]).missing).toEqual(["tests/b.test.ts"]);
  expect(checkCoverage(["tests/a.test.ts"], [a, a]).repeated).toEqual(["tests/a.test.ts"]);
  expect(checkCoverage([], [a]).unexpected).toEqual(["tests/a.test.ts"]);
  expect(checkCoverage(["tests/a.test.ts"], [report(suite("tests/a.test.ts", 0))]).missing).toEqual(["tests/a.test.ts"]);
});

test("a suite with failures is failed; nested suites of one file count once; escaped names are read", () => {
  expect(checkCoverage(["tests/a.test.ts"], [report(suite("tests/a.test.ts", 2, 1))]).failed).toEqual(["tests/a.test.ts"]);
  const nested = report(`<testsuite name="x" file="tests/a&amp;b.test.ts" tests="2" failures="0">${suite("tests/a&amp;b.test.ts")}</testsuite>`);
  expect(checkCoverage(["tests/a&b.test.ts"], [nested])).toEqual({ missing: [], repeated: [], unexpected: [], failed: [] });
});

test("the shard file is checked: 1 to 16 lanes and string globs", () => {
  expect(readShardCfg('{"lanes":4,"alone":["tests/*.e2e.test.ts"]}')).toEqual({ lanes: 4, alone: ["tests/*.e2e.test.ts"] });
  for (const bad of ["", "{}", '{"lanes":0,"alone":[]}', '{"lanes":17,"alone":[]}', '{"lanes":1.5,"alone":[]}', '{"lanes":2,"alone":[1]}', '{"lanes":2}']) expect(() => readShardCfg(bad)).toThrow("tests/shards.json");
});

test("the inventory has each test file name that Bun runs, and nothing else", () => {
  const root = project({ "tests/a.test.ts": "", "tests/sub/b_test.tsx": "", "tests/c.spec.js": "", "tests/d_spec.mjs": "", "tests/helper.ts": "", "tests/node_modules/x.test.ts": "", "src/e.test.ts": "" });
  expect(listTests(root)).toEqual(["tests/a.test.ts", "tests/c.spec.js", "tests/d_spec.mjs", "tests/sub/b_test.tsx"]);
});

const OK = 'import { test } from "bun:test"; test("ok", () => {});';
const run = async (files: Record<string, string>) => {
  const root = project({ "tests/a.test.ts": OK, "tests/b.test.ts": OK, ...files });
  const lines: string[] = [];
  const exit = await runShards({ root, cfg: { lanes: 2, alone: [] }, out: (l) => lines.push(l) });
  return { exit, text: lines.join("\n"), last: lines.at(-1) };
};

test("all pass: exit 0 and one line that counts the files; a skipped test counts as run", async () => {
  const r = await run({ "tests/skip.test.ts": 'import { test } from "bun:test"; test.skip("later", () => {});' });
  expect(r.exit).toBe(0);
  expect(r.last).toBe("tests: 3 files, 3 ran, 0 failed");
});

test("a test that ends its process with exit 0 fails the check and is named", async () => {
  const r = await run({ "tests/quit.test.ts": 'import { test } from "bun:test"; test("quits", () => process.exit(0));' });
  expect(r.exit).toBe(1);
  expect(r.text).toMatch(/no result: .*tests\/quit\.test\.ts/);
});

test("a file with no tests, and a file that throws while loading, fail the check and are named", async () => {
  const empty = await run({ "tests/none.test.ts": "export {};" });
  expect(empty.exit).toBe(1);
  expect(empty.text).toContain("no result: tests/none.test.ts");
  const broken = await run({ "tests/broken.test.ts": 'throw new Error("cannot load this");' });
  expect(broken.exit).toBe(1);
  expect(broken.text).toContain("no result: tests/broken.test.ts");
  expect(broken.text).toContain("cannot load this");
});

test("no test files at all is a failure", async () => {
  expect(await runShards({ root: project({ "src/x.ts": "" }), cfg: { lanes: 2, alone: [] }, out: () => {} })).toBe(1);
});

test("a failing test fails the check, shows why, and runs once more alone", async () => {
  const r = await run({ "tests/bad.test.ts": 'import { expect, test } from "bun:test"; test("is wrong", () => expect("left").toBe("right"));' });
  expect(r.exit).toBe(1);
  expect(r.text).toContain("is wrong");
  expect(r.text).toContain('"right"');
  expect(r.text).toContain("tests/bad.test.ts: failed again alone");
  expect(r.last).toBe("tests: 3 files, 3 ran, 1 failed");
});

test("a test that passes alone still fails the check, and keeps its first error", async () => {
  const r = await run({ "tests/once.test.ts": 'import { test } from "bun:test"; import { existsSync, writeFileSync } from "node:fs"; test("first run only", () => { if (!existsSync("ran")) { writeFileSync("ran", ""); throw new Error("only the first time"); } });' });
  expect(r.exit).toBe(1);
  expect(r.text).toContain("tests/once.test.ts: passed alone: check for shared state or load");
  expect(r.text).toContain("only the first time");
});

test("a stop ends every process and fails the check", async () => {
  const stop = new AbortController();
  const root = project({ "tests/long.test.ts": 'import { test } from "bun:test"; import { writeFileSync } from "node:fs"; test("waits", async () => { const p = Bun.spawn(["sleep", "300"]); writeFileSync("pids", `${process.pid} ${p.pid}`); await p.exited; }, 300000);' });
  const done = runShards({ root, cfg: { lanes: 1, alone: [] }, out: () => {}, signal: stop.signal });
  const end = Date.now() + 20_000;
  while (!existsSync(join(root, "pids")) && Date.now() < end) await Bun.sleep(50);
  const pids = readFileSync(join(root, "pids"), "utf8").split(" ").map(Number);
  stop.abort();
  expect(await done).toBe(1);
  await Bun.sleep(200);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
}, 30_000);

/** A test that writes `mark` to the log, waits until the log holds `need`, and writes the end mark. The wait, not a fixed
 *  time, makes two files overlap: a busy host can start the second one late. */
const meets = (mark: string, end: string, need: string) =>
  `import { test } from "bun:test"; import { appendFileSync, readFileSync } from "node:fs"; test("t", async () => { appendFileSync("log", "${mark}"); const stop = Date.now() + 8_000; while (!${need}.test(readFileSync("log", "utf8"))) { if (Date.now() > stop) throw new Error("nothing ran beside this file"); await Bun.sleep(10); } await Bun.sleep(100); appendFileSync("log", "${end}"); }, 10_000);`;

test("no more batches run at once than there are lanes", async () => {
  const root = project(Object.fromEntries(["a", "b", "c", "d"].map((n) => [`tests/${n}.test.ts`, meets("+", "-", "/[+].*[+]/")])));
  expect(await runShards({ root, cfg: { lanes: 2, alone: [] }, batch: 1, out: () => {} })).toBe(0);
  let now = 0;
  let most = 0;
  for (const ch of readFileSync(join(root, "log"), "utf8")) most = Math.max(most, (now += ch === "+" ? 1 : -1));
  expect(most).toBe(2);
}, 30_000);

test("the temp files go to memory when it has room, else to the disk; nothing stays behind", async () => {
  const memory = mkdtempSync(join(tmpdir(), "neo-shm-"));
  const where = 'import { test } from "bun:test"; import { appendFileSync } from "node:fs"; import { tmpdir } from "node:os"; test("t", () => appendFileSync("tmp", tmpdir()));';
  for (const [freeMb, inMemory] of [[1, true], [1e9, false]] as const) {
    const root = project({ "tests/a.test.ts": where });
    const lines: string[] = [];
    expect(await runShards({ root, cfg: { lanes: 1, alone: [], memoryTmp: { dir: memory, freeMb } }, out: (l) => lines.push(l) })).toBe(0);
    expect(readFileSync(join(root, "tmp"), "utf8").startsWith(memory + "/")).toBe(inMemory);
    expect(lines.join("\n").includes("on disk")).toBe(!inMemory);
    expect(readdirSync(memory)).toEqual([]);
  }
});

test("a run removes the memory of a killed run, and keeps the folder of a live one and every other file", async () => {
  const memory = mkdtempSync(join(tmpdir(), "neo-shm-"));
  const dead = Bun.spawnSync(["true"]).pid;
  for (const d of [`neo-test-shards-${dead}-a`, `neo-test-shards-${process.pid}-b`, "neo-test-shards-x", "other"]) mkdirSync(join(memory, d));
  expect(await runShards({ root: project({ "tests/a.test.ts": OK }), cfg: { lanes: 1, alone: [], memoryTmp: { dir: memory, freeMb: 1 } }, out: () => {} })).toBe(0);
  expect(readdirSync(memory).sort()).toEqual([`neo-test-shards-${process.pid}-b`, "neo-test-shards-x", "other"]);
});

test("one lane at least is free of the files that run alone, as long as others wait", async () => {
  // Each long file waits for the small one. With both lanes full of long files it never starts, and the run fails.
  const root = project(Object.fromEntries([...["a", "b", "c"].map((n) => [`tests/${n}.e2e.test.ts`, meets("B", "b", "/s/")]), ["tests/x.test.ts", meets("s", "e", "/B/")]]));
  expect(await runShards({ root, cfg: { lanes: 2, alone: ["tests/*.e2e.test.ts"] }, batch: 1, out: () => {} })).toBe(0);
}, 60_000);

const TOOL = join(import.meta.dir, "..", "tools", "test-shards.ts");
function command(env: Record<string, string> = {}) {
  const root = project({ "tests/a.test.ts": OK, "tests/shards.json": '{"lanes":1,"alone":[]}' });
  const lock = join(root, "heavy.lock");
  const start = () => Bun.spawn([process.execPath, "--no-env-file", TOOL], { cwd: root, env: { ...process.env, NEO_HEAVY_LOCK: lock, NEO_HEAVY_HELD: "", ...env }, stdout: "pipe", stderr: "pipe" });
  return { lock, start };
}
async function hold(lock: string): Promise<() => Promise<void>> {
  const p = Bun.spawn(["flock", lock, "sh", "-c", "echo held; read x"], { stdin: "pipe", stdout: "pipe" });
  await p.stdout.getReader().read();
  return async () => { p.stdin.end(); await p.exited; };
}
const free = (lock: string) => Bun.spawnSync(["flock", "-n", lock, "true"]).exitCode === 0;

test("the command waits for another heavy check, runs after it, and frees the lock (#20)", async () => {
  const c = command();
  const release = await hold(c.lock);
  const p = c.start();
  expect(await Promise.race([p.exited, Bun.sleep(1_000).then(() => "waits")])).toBe("waits");
  await release();
  const text = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(text).toContain("waiting for another heavy check");
  expect(text).toContain("tests: 1 files, 1 ran, 0 failed");
  expect(free(c.lock)).toBe(true);
}, 30_000);

test("after the wait limit the command runs anyway and says so; inside a heavy check it does not wait (#20)", async () => {
  for (const [env, says] of [[{ NEO_HEAVY_WAIT_SEC: "1" }, "running anyway"], [{ NEO_HEAVY_HELD: "1" }, "tests: 1 files"]] as const) {
    const c = command(env);
    const release = await hold(c.lock);
    const p = c.start();
    const text = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    expect(text).toContain(says);
    await release();
  }
}, 30_000);

test("the tests see that their check holds the lock (#20)", async () => {
  const c = command();
  writeFileSync(join(c.lock, "..", "tests", "b.test.ts"), 'import { expect, test } from "bun:test"; test("held", () => { expect(process.env.NEO_HEAVY_HELD).toBe("1"); expect(Bun.spawnSync(["flock", "-n", process.env.NEO_HEAVY_LOCK!, "true"]).exitCode).toBe(1); });');
  expect(await c.start().exited).toBe(0);
}, 30_000);

test("a stop while the command waits ends it with exit 1 (#20)", async () => {
  const c = command();
  const release = await hold(c.lock);
  const p = c.start();
  await p.stdout.getReader().read(); // the waiting line
  p.kill("SIGTERM");
  expect(await p.exited).toBe(1);
  await release();
  await Bun.sleep(200);
  expect(free(c.lock)).toBe(true);
}, 30_000);

test("noise does not hide which file failed or why, also in the first part of the output", async () => {
  const noise = 'import { expect, test } from "bun:test"; test("noise", () => { for (let i = 0; i < 4000; i++) console.log("x".repeat(100)); });';
  const r = await run({ "tests/a.test.ts": noise, "tests/bad.test.ts": 'import { expect, test } from "bun:test"; test("is wrong", () => expect("left").toBe("right"));' });
  expect(r.exit).toBe(1);
  expect(r.text.slice(0, 2_000)).toContain("failed: tests/bad.test.ts");
  expect(r.text).toContain("is wrong");
  expect(r.text).toContain('"right"');
  expect(r.text.length).toBeLessThan(200_000);
});

test.each(["SIGKILL", "SIGHUP"] as const)("%s on a running command frees the lock and leaves no test process (#20)", async (signal) => {
  const c = command();
  const root = join(c.lock, "..");
  writeFileSync(join(root, "tests", "b.test.ts"), 'import { test } from "bun:test"; import { writeFileSync } from "node:fs"; test("waits", async () => { writeFileSync("pid", String(process.pid)); await Bun.sleep(60_000); }, 90_000);');
  const p = c.start();
  const end = Date.now() + 15_000;
  while (!existsSync(join(root, "pid")) && Date.now() < end) await Bun.sleep(50);
  const pid = Number(readFileSync(join(root, "pid"), "utf8"));
  expect(free(c.lock)).toBe(false);
  p.kill(signal);
  await p.exited;
  await Bun.sleep(500);
  expect(free(c.lock)).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
}, 30_000);

test("without flock the command says so and runs (#20)", async () => {
  const c = command({ PATH: "/nonexistent" });
  const p = c.start();
  const text = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(text).toContain("heavy check lock not available");
}, 30_000);
