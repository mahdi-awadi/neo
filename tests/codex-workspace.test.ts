import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { gitMetadataDirectories } from "../tools/verify-codex-workspace";
import { createCodexIgnoreUserConfigWrapper, prepareCodexWorkspace } from "../src/engine/codex-workspace";

const made: string[] = [];
afterEach(() => made.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function scratch(prefix = "neo-codex-workspace-"): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  made.push(path);
  return path;
}

// Some concurrent test files temporarily replace and remove TMPDIR. Unix-domain sockets need a
// stable parent for the duration of an asynchronous listen, so this fixture uses the POSIX system
// temporary root rather than mutable process-wide test state.
function socketScratch(): string {
  const path = mkdtempSync("/tmp/neo-codex-socket-");
  made.push(path);
  return path;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function linkedWorktree(): { repo: string; worktree: string } {
  const repo = scratch();
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Neo test"]);
  git(repo, ["config", "user.email", "neo-test@example.invalid"]);
  writeFileSync(join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "seed.txt"]);
  git(repo, ["commit", "-m", "seed"]);
  const worktree = join(scratch("neo-codex-linked-"), "worktree");
  git(repo, ["worktree", "add", "-b", "codex-test", worktree]);
  return { repo, worktree };
}

test("the CLI diagnostic resolves only the linked worktree Git metadata directories", async () => {
  const { repo, worktree } = linkedWorktree();
  const dirs = await gitMetadataDirectories(worktree);
  expect(dirs).toEqual([
    realpathSync(join(repo, ".git")),
    realpathSync(join(repo, ".git", "worktrees", "worktree")),
  ]);
  // `git add` performs Git's normal index.lock transaction in the external worktree git-dir.
  writeFileSync(join(worktree, "changed.txt"), "changed\n");
  git(worktree, ["add", "changed.txt"]);
  expect(git(worktree, ["diff", "--cached", "--name-only"])).toBe("changed.txt\n");
});

const fullProfile = { default_permissions: ":danger-full-access", features: { network_proxy: false } };

test("the worker workspace builder refuses all scoped or offline profiles before socket access", async () => {
  let probes = 0;
  for (const options of [
    { sandboxMode: "workspace-write", network: "public" }, { sandboxMode: "read-only", network: "public" },
    { sandboxMode: "danger-full-access", network: "disabled" }, { sandboxMode: "danger-full-access", network: "restricted" },
    { sandboxMode: "danger-full-access", network: "public", directNetwork: false },
  ]) {
    await expect(prepareCodexWorkspace(scratch(), "/run/docker.sock", undefined, options as never,
      (path) => { probes++; return path; })).rejects.toThrow("requires full access");
  }
  expect(probes).toBe(0);
});

test("default workspace preparation never produces a sandbox or Git write exceptions", async () => {
  const { repo, worktree } = linkedWorktree();
  for (const dir of [repo, worktree, scratch()]) {
    const workspace = await prepareCodexWorkspace(dir);
    expect(workspace.config).toEqual(fullProfile);
    expect(workspace.env).toEqual({});
  }
});

test("an invalid configured socket fails closed without changing permission profiles", async () => {
  await expect(prepareCodexWorkspace(scratch(), join(tmpdir(), "neo-no-such-docker.sock"))).rejects.toThrow("inaccessible or not a Unix socket");
});

test("an opted-in real Unix socket is canonicalized for Docker routing without a sandbox allowlist", async () => {
  const folder = socketScratch();
  const socket = join(folder, "docker.sock");
  const alias = join(folder, "docker-alias.sock");
  mkdirSync(folder, { recursive: true });
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
  } catch (error) {
    // The managed Codex sandbox forbids creating Unix-domain listeners (EPERM). This host-level
    // restriction cannot exercise a real socket; normal development/target hosts still do.
    if ((error as NodeJS.ErrnoException).code === "EPERM") return;
    throw error;
  }
  symlinkSync(socket, alias);
  try {
    const workspace = await prepareCodexWorkspace(folder, alias);
    const canonical = realpathSync(socket);
    expect(workspace.env).toEqual({ DOCKER_HOST: `unix://${canonical}`, DOCKER_CONTEXT: "" });
    expect(workspace.config).toEqual(fullProfile);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test("legacy domain preferences cannot add permission tables to the default", async () => {
  expect((await prepareCodexWorkspace(scratch(), undefined, ["GitHub.COM", "github.com"])).config).toEqual(fullProfile);
});

test("the private launcher injects --ignore-user-config and is removed after its one turn", async () => {
  const parent = scratch("neo-codex-launchers-");
  const binary = join(parent, "fake-codex");
  const observed = join(parent, "arguments");
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "${"$"}@" > '${observed}'\n`);
  chmodSync(binary, 0o700);
  const previous = process.env.NEO_CODEX_LAUNCHER_DIR;
  process.env.NEO_CODEX_LAUNCHER_DIR = parent;
  try {
    const wrapper = createCodexIgnoreUserConfigWrapper(binary);
    expect(statSync(wrapper.path).mode & 0o777).toBe(0o700);
    expect(spawnSync(wrapper.path, ["wrong"], { encoding: "utf8" }).status).toBe(64);
    expect(spawnSync(wrapper.path, ["exec", "--json", "resume", "fixture"], { encoding: "utf8" }).status).toBe(0);
    expect(readFileSync(observed, "utf8").trim().split("\n")).toEqual(["exec", "--ignore-user-config", "--json", "resume", "fixture"]);
    const directory = join(wrapper.path, "..");
    await wrapper.close();
    expect(existsSync(directory)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.NEO_CODEX_LAUNCHER_DIR;
    else process.env.NEO_CODEX_LAUNCHER_DIR = previous;
  }
});

test("Git discovery yields to the daemon, uses one query and rejects partial grants", async () => {
  const root = scratch();
  const bin = join(root, "git");
  const original = process.env.PATH;
  try {
    process.env.PATH = root + ":" + original;
    writeFileSync(bin, '#!/bin/sh\necho call >> calls\nsleep 0.1\nprintf "%s\\n" "$PWD" "$PWD"\n', { mode: 0o700 });
    let yielded = false;
    const timer = setTimeout(() => { yielded = true; }, 0);
    const dirs = await gitMetadataDirectories(root);
    clearTimeout(timer);
    expect(yielded).toBe(true);
    expect(dirs).toEqual([realpathSync(root)]);
    expect(readFileSync(join(root, "calls"), "utf8")).toBe("call\n");
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$PWD"\n');
    expect(await gitMetadataDirectories(root)).toEqual([]);
    writeFileSync(bin, '#!/bin/sh\nsleep 1\nprintf "%s\\n" "$PWD" "$PWD"\n');
    expect(await gitMetadataDirectories(root, 10)).toEqual([]);
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});
