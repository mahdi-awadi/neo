// One heavy check at a time on the host (GitHub #20): a deep scan waits for another heavy check. Waiting never changes
// what is scanned or the result.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCAN = join(import.meta.dir, "..", "tools", "security", "scan.sh");
const WAITING = "waiting for another heavy check";
const ANYWAY = "running anyway";

function setup(env: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "neo-heavy-"));
  const repo = join(dir, "repo");
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  mkdirSync(join(repo, "src"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", repo]);
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // Docker answers. Semgrep reports one high finding, and every other scanner gives no output.
  const found = JSON.stringify({ results: [{ check_id: "r.x", path: "src/a.ts", start: { line: 1 }, extra: { severity: "ERROR", message: "m", lines: "x" } }] });
  writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$1" = exec ] && [ "$2" = -i ] && cat >/dev/null\ncase " $* " in *" -w "*" semgrep "*) echo '${found}'; exit 1;; esac\nexit 0\n`);
  chmodSync(join(bin, "docker"), 0o755);
  const lock = join(dir, "heavy.lock");
  const scan = (mode: string, ...args: string[]) =>
    Bun.spawn(["bash", SCAN, mode, repo, ...args], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NEO_SEC_OSV_LOCK: join(dir, "osv.lock"), NEO_HEAVY_LOCK: lock, NEO_HEAVY_HELD: undefined, NEO_PUSH_SCAN: "deep", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  return { dir, repo, lock, scan };
}

/** Another process holds the lock until `release`. */
async function hold(lock: string): Promise<{ release: () => Promise<void> }> {
  const p = Bun.spawn(["flock", lock, "sh", "-c", "echo held; read x"], { stdin: "pipe", stdout: "pipe" });
  await p.stdout.getReader().read();
  return { release: async () => { p.stdin.end(); await p.exited; } };
}

const done = async (p: ReturnType<ReturnType<typeof setup>["scan"]>) => {
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { text: out + err, exit };
};

test.each(["push", "full", "baseline"])("%s waits for the holder, says so, and runs after it", async (mode) => {
  const args = mode === "push" ? ["HEAD"] : [];
  const s = setup();
  const free = await done(s.scan(mode, ...args));
  expect(free.text).not.toContain(WAITING);
  const h = await hold(s.lock);
  const p = s.scan(mode, ...args);
  const early = await Promise.race([p.exited, Bun.sleep(1_500).then(() => "waits")]);
  expect(early).toBe("waits");
  await h.release();
  const r = await done(p);
  expect(r.text).toContain(WAITING);
  expect(r.text).not.toContain(ANYWAY);
  expect(r.exit).toBe(free.exit);
  expect(free.exit).toBe(mode === "baseline" ? 0 : 1);
  const findings = (text: string) => text.split("\n").filter((l) => l && !l.includes(WAITING));
  if (mode !== "baseline") expect(free.text).toContain("r.x");
  expect(findings(r.text)).toEqual(findings(free.text));
}, 60_000);

test("after the wait limit the scan runs anyway and says so", async () => {
  const s = setup({ NEO_HEAVY_WAIT_SEC: "1" });
  const h = await hold(s.lock);
  const r = await done(s.scan("full"));
  await h.release();
  expect(r.text).toContain(ANYWAY);
  expect(r.text).toContain("r.x");
}, 60_000);

test("the file scan, the commit scan and the scope question never wait", async () => {
  const s = setup();
  const h = await hold(s.lock);
  for (const args of [["file", join(s.repo, "src", "a.ts")], ["staged"], ["scope", "HEAD"]]) {
    const r = await done(s.scan(args[0]!, ...args.slice(1)));
    expect(r.text).not.toContain(WAITING);
  }
  await h.release();
}, 60_000);

test("a scan inside a heavy check does not wait for its parent", async () => {
  const s = setup({ NEO_HEAVY_HELD: "1" });
  const h = await hold(s.lock);
  const r = await done(s.scan("full"));
  await h.release();
  expect(r.text).not.toContain(WAITING);
}, 60_000);

test("a lock file that cannot be opened gives a warning, and the scan runs", async () => {
  const s = setup({ NEO_HEAVY_LOCK: "/proc/no-such/lock" });
  const r = await done(s.scan("full"));
  expect(r.text).toContain("heavy check lock not available");
  expect(r.text).toContain("r.x");
}, 60_000);

const LIB = join(import.meta.dir, "..", "tools", "security", "lib.sh");
const lib = (script: string, lock: string) => Bun.spawnSync(["bash", "-c", `source "${LIB}"; ${script}`], { env: { ...process.env, NEO_HEAVY_LOCK: lock, NEO_HEAVY_HELD: undefined, NEO_HEAVY_WAIT_SEC: "1" } });

test("without flock the scan says so and goes on", () => {
  const r = lib("PATH=/nonexistent; sec_heavy_lock; echo ran", join(mkdtempSync(join(tmpdir(), "neo-heavy-")), "l"));
  expect(r.stderr.toString()).toContain("heavy check lock not available");
  expect(r.stdout.toString()).toContain("ran");
});

test("a server that the project's test command leaves behind does not keep the lock", async () => {
  const s = setup();
  mkdirSync(join(s.repo, ".security"));
  const pidFile = join(s.dir, "pid");
  writeFileSync(join(s.repo, ".security", "config.json"), JSON.stringify({ testCmd: `sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}` }));
  await done(s.scan("push", "HEAD"));
  const pid = Number(await Bun.file(pidFile).text());
  expect(process.kill(pid, 0)).toBe(true);
  expect(Bun.spawnSync(["flock", "-n", s.lock, "true"]).exitCode).toBe(0);
  process.kill(pid);
}, 60_000);

test("after the wait limit a check inside this one does not wait again", async () => {
  const lock = join(mkdtempSync(join(tmpdir(), "neo-heavy-")), "l");
  const h = await hold(lock);
  const r = lib("sec_heavy_lock; bash -c 'echo held=$NEO_HEAVY_HELD'", lock);
  await h.release();
  expect(r.stdout.toString()).toContain(ANYWAY);
  expect(r.stdout.toString()).toContain("held=1");
});
