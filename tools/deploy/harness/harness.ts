/**
 * Plumbing of the opt-in deploy harness (W5 T31, spec 14 H, ADR-0095). Everything runs on this machine: a registry
 * and a Debian host with sshd, both published on 127.0.0.1 only, from `compose.yml` (images pinned by digest).
 * The real shim is compiled by `tools/deploy/build-shim.ts` and installed with the real `install-host.sh`.
 * Keys and known-hosts files live in a temp folder; nothing touches ~/.ssh. `stopHarness` removes the containers,
 * the network, the built image and the temp folder, and the start path calls it on any failure.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "../../..");
const HERE = import.meta.dir;
const REVISION_LABEL = "org.opencontainers.image.revision";
export const HOST_NAME = "harness-1";
export const SSH_USER = "neo-deploy";
export const SERVICES = { api: "acme/shop-api", worker: "acme/shop-worker" } as const;

export interface Run { exit: number; stdout: string; stderr: string }

/** One argv, no shell. */
export async function run(argv: string[], o: { env?: Record<string, string>; stdin?: string; cwd?: string } = {}): Promise<Run> {
  const proc = Bun.spawn(argv, {
    cwd: o.cwd, env: { ...process.env, ...(o.env ?? {}) }, stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exit, stdout, stderr };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function freePort(): Promise<number> {
  return new Promise((ok, bad) => {
    const s = createServer();
    s.once("error", bad);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

export interface Harness {
  project: string; tmp: string; container: string; sshPort: number; registryPort: number;
  keyPath: string; knownHostsDir: string; hostKey: string; env: Record<string, string>;
}

/** The host config the shim reads. The registry host is in the repository names, so the engine and the shim agree. */
export function hostConfig(registryPort: number): unknown {
  const repo = (n: string) => `127.0.0.1:${registryPort}/${n}`;
  return {
    version: 1, host: HOST_NAME, env: "prod",
    projects: {
      shop: {
        driver: "compose",
        compose: { dir: "/opt/apps/shop", files: ["compose.yaml"], project: "shop" },
        services: { api: { repo: repo(SERVICES.api) }, worker: { repo: repo(SERVICES.worker) } },
        migrate: { service: "api", network: "shop_default", envFile: "/etc/neo-deploy/env.d/shop-migrate.env", command: ["./migrate", "up"] },
        backup: { command: ["/usr/local/bin/shop-backup"], restorePointLine: "^NEO_RESTORE_POINT=(.+)$" },
      },
    },
  };
}

const hostEnv = (h: { env: Record<string, string> }) => h.env;

export const docker = (h: Pick<Harness, "env">, ...args: string[]): Promise<Run> => run(["docker", ...args], { env: hostEnv(h) });

/** `docker exec` in the host container. */
export function exec(h: Harness, argv: string[], o: { user?: string; stdin?: string } = {}): Promise<Run> {
  return run(["docker", "exec", ...(o.stdin !== undefined ? ["-i"] : []), "-u", o.user ?? "root", h.container, ...argv], { stdin: o.stdin });
}

async function must(r: Promise<Run>, what: string): Promise<Run> {
  const x = await r;
  if (x.exit !== 0) throw new Error(`${what} failed (exit ${x.exit}): ${(x.stderr || x.stdout).slice(-2000)}`);
  return x;
}

/** Compiles the real shim and returns its path and checksum. */
export async function buildShim(): Promise<{ path: string; sha: string }> {
  const r = await must(run(["bun", join(REPO_ROOT, "tools/deploy/build-shim.ts")], { cwd: REPO_ROOT }), "build-shim");
  const path = r.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("/") && l.includes("neo-deploy-shim-")) ?? "";
  const sha = /sha256 ([0-9a-f]{64})/.exec(r.stdout)?.[1] ?? "";
  if (!path.startsWith(join(REPO_ROOT, "dist")) || !sha) throw new Error("build-shim gave no output file");
  return { path, sha };
}

export async function startHarness(): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), "neo-deploy-harness-"));
  const sshDir = join(tmp, ".ssh");
  mkdirSync(sshDir, { mode: 0o700 });
  const keyPath = join(sshDir, "neo-deploy-harness");
  const project = `neo-harness-${randomBytes(4).toString("hex")}`;
  const sshPort = await freePort();
  const registryPort = await freePort();
  const env = {
    HARNESS_SSH_PORT: String(sshPort), HARNESS_REGISTRY_PORT: String(registryPort), HARNESS_HOST_IMAGE: `${project}-host:local`,
  };
  const h: Harness = {
    project, tmp, container: "", sshPort, registryPort, keyPath, knownHostsDir: join(tmp, "known-hosts"), hostKey: "", env,
  };
  try {
    await must(run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "neo-deploy-harness", "-f", keyPath]), "ssh-keygen");
    chmodSync(keyPath, 0o600);
    const shim = await buildShim();
    const compose = ["compose", "-p", project, "-f", join(HERE, "compose.yml")];
    await must(docker(h, ...compose, "up", "-d", "--build"), "compose up");
    h.container = (await must(docker(h, ...compose, "ps", "-q", "host"), "compose ps")).stdout.trim();
    if (!h.container) throw new Error("the host container did not start");

    // The address sshd sees for a connection that comes through the published port: the bridge gateway.
    const gw = (await must(docker(h, "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}", h.container), "inspect")).stdout.trim();
    if (!/^[0-9.]+$/.test(gw)) throw new Error(`no gateway address: ${gw}`);

    await must(exec(h, ["mkdir", "-p", "/tmp/harness-in"]), "mkdir");
    const put = async (src: string, dest: string) => must(docker(h, "cp", src, `${h.container}:/tmp/harness-in/${dest}`), `cp ${dest}`);
    await put(`${keyPath}.pub`, "key.pub");
    await put(shim.path, "shim");
    await put(join(REPO_ROOT, "tools/deploy/install-host.sh"), "install-host.sh");
    const cfgFile = join(tmp, "config.json");
    await Bun.write(cfgFile, `${JSON.stringify(hostConfig(registryPort), null, 2)}\n`);
    await put(cfgFile, "config.json");
    await must(exec(h, ["chown", "-R", "root:root", "/tmp/harness-in"]), "chown");
    await must(exec(h, ["chmod", "0755", "/tmp/harness-in/shim", "/tmp/harness-in/install-host.sh"]), "chmod");
    await must(exec(h, ["chmod", "0644", "/tmp/harness-in/config.json", "/tmp/harness-in/key.pub"]), "chmod");
    // The migrate env file must exist before the installer validates the config (it creates the folder later).
    await must(exec(h, ["sh", "-c", `mkdir -p /etc/neo-deploy/env.d && printf 'DB=%s\\n' ${crypto.randomUUID()} > /etc/neo-deploy/env.d/shop-migrate.env && chmod 0640 /etc/neo-deploy/env.d/shop-migrate.env`]), "secret file");
    await must(exec(h, [
      "bash", "/tmp/harness-in/install-host.sh", "--pubkey", "/tmp/harness-in/key.pub", "--from", gw,
      "--shim", "/tmp/harness-in/shim", "--sha256", shim.sha, "--config", "/tmp/harness-in/config.json",
    ]), "install-host.sh");
    await must(exec(h, ["/usr/sbin/sshd"]), "sshd");
    const pub = (await must(exec(h, ["cat", "/etc/ssh/ssh_host_ed25519_key.pub"]), "host key")).stdout.trim().split(" ");
    h.hostKey = `${pub[0]} ${pub[1]}`;
    return h;
  } catch (e) {
    await stopHarness(h);
    throw e;
  }
}

/** Removes the containers, the network, the volumes, the built image and the temp folder. Never throws. */
export async function stopHarness(h: Harness): Promise<void> {
  try {
    await docker(h, "compose", "-p", h.project, "-f", join(HERE, "compose.yml"), "down", "-v", "--rmi", "local", "--remove-orphans", "-t", "2");
  } catch { /* best effort */ }
  try { await docker(h, "image", "rm", "-f", h.env.HARNESS_HOST_IMAGE ?? ""); } catch { /* already gone */ }
  try { rmSync(h.tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Clears the shim's state and the fake docker, then seeds what runs and which images the host holds. */
export async function resetHost(h: Harness, seed: { running: Record<string, string>; images: Record<string, string> }): Promise<void> {
  await must(exec(h, ["sh", "-c", "rm -rf /var/lib/neo-deploy/* /var/lib/fake-docker && install -d -o neo-deploy -g neo-deploy -m 0755 /var/lib/fake-docker"]), "reset");
  await writeState(h, "running.tsv", Object.entries(seed.running).map(([s, i]) => `${s}\t${i}`).join("\n") + "\n");
  await writeState(h, "images.tsv", Object.entries(seed.images).map(([i, r]) => `${i}\t${r}`).join("\n") + "\n");
}

export async function writeState(h: Harness, name: string, text: string): Promise<void> {
  await must(exec(h, ["sh", "-c", 'cat > "/var/lib/fake-docker/$1"', "_", name], { user: SSH_USER, stdin: text }), `write ${name}`);
}
export async function removeState(h: Harness, name: string): Promise<void> {
  await must(exec(h, ["rm", "-f", `/var/lib/fake-docker/${name}`], { user: SSH_USER }), `remove ${name}`);
}
export async function readState(h: Harness, name: string): Promise<string> {
  const r = await exec(h, ["cat", `/var/lib/fake-docker/${name}`], { user: SSH_USER });
  return r.exit === 0 ? r.stdout : "";
}
/** The lines of the fake docker's log that start with `kind` ("pull", "up", "migrate"). */
export async function logLines(h: Harness, kind: string): Promise<string[]> {
  return (await readState(h, "log")).split("\n").filter((l) => l.startsWith(`${kind} `));
}

/** Pushes a config-only image to the local registry over its HTTP API; returns the manifest digest. */
export async function pushImage(h: Harness, name: string, tag: string, revision: string, salt: string): Promise<string> {
  const base = `http://127.0.0.1:${h.registryPort}/v2/${name}`;
  const config = Buffer.from(JSON.stringify({
    architecture: "amd64", os: "linux", config: { Labels: { [REVISION_LABEL]: revision, "harness.salt": salt } },
    rootfs: { type: "layers", diff_ids: [] },
  }));
  const dig = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
  const start = await fetch(`${base}/blobs/uploads/`, { method: "POST" });
  const loc = start.headers.get("location");
  if (start.status !== 202 || !loc) throw new Error(`registry refused an upload (${start.status})`);
  const url = new URL(loc, base);
  url.searchParams.set("digest", dig(config));
  const put = await fetch(url, { method: "PUT", body: config, headers: { "content-type": "application/octet-stream" } });
  if (put.status !== 201) throw new Error(`registry refused the config blob (${put.status})`);
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", size: config.length, digest: dig(config) }, layers: [],
  }));
  const m = await fetch(`${base}/manifests/${tag}`, {
    method: "PUT", body: manifest, headers: { "content-type": "application/vnd.docker.distribution.manifest.v2+json" },
  });
  if (m.status !== 201) throw new Error(`registry refused the manifest (${m.status}): ${await m.text()}`);
  return dig(manifest);
}

export const readText = (p: string): string => readFileSync(p, "utf8");
