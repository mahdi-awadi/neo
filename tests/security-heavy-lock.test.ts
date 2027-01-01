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
  // Docker answers and every scanner gives no output: each part is recorded as missing at once, and the scan ends.
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = exec ] && [ "$2" = -i ] && cat >/dev/null\nexit 0\n');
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
}, 60_000);

test("after the wait limit the scan runs anyway and says so", async () => {
  const s = setup({ NEO_HEAVY_WAIT_SEC: "1" });
  const h = await hold(s.lock);
  const r = await done(s.scan("full"));
  await h.release();
  expect(r.text).toContain(ANYWAY);
  expect(r.exit).toBe(0);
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
  expect(r.exit).toBe(0);
}, 60_000);
