// One short-lived, networkless Docker container per stdio read. A permitted image
// ID is the only externally supplied part of the fixed command. No host mounts,
// project directory, credentials, ambient CLI configuration or registry pulls.
import { execFile, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const run = promisify(execFile);
const options = { env: { HOME: "/nonexistent", DOCKER_CONFIG: "/nonexistent" }, cwd: "/" };
const socket = "--host=unix:///var/run/docker.sock";
const maxSessions = 4;
let active = 0;

function dockerCli() {
  if (process.platform !== "linux") throw Error();
  for (const path of ["/usr/bin/docker", "/usr/local/bin/docker"]) {
    let here = "";
    if (path.slice(1).split("/").every(p => {
      here += "/" + p;
      const st = lstatSync(here, { throwIfNoEntry:false });
      return st?.uid === 0 && !(st.mode & 0o022) && (here === path ? st.isFile() : st.isDirectory());
    })) return path;
  }
  throw Error();
}

export interface McpMessage { id?: number; method: string; params?: unknown }

/** Strict request-response NDJSON. There is no generic subprocess interface or
 * server-driven request handling. Backpressure bounds output before decoding. */
export async function withStdio(
  endpoint: string, signal: AbortSignal, limit: number,
  runSession: (exchange: (request: McpMessage) => Promise<unknown>) => Promise<unknown>,
) {
  if (!/^stdio:sha256:[a-f0-9]{64}$/.test(endpoint) || active >= maxSessions) throw Error();
  const cli = dockerCli(), image = endpoint.slice("stdio:".length);
  const name = "neo-mcp-" + randomUUID();
  let creating = false;
  let confirmed = false;
  let disconnect: (() => void) | undefined;
  active++;
  try {
    signal.throwIfAborted();
    const inspection = await run(cli, [socket, "image", "inspect", "--format",
      '{{.Id}} {{if (index .Config "Volumes")}}yes{{else}}no{{end}}', image],
      { ...options, signal, maxBuffer:4096, killSignal:"SIGKILL", timeout:5000 });
    if (inspection.stdout.trim() !== image + " no") throw Error();
    // Do not create anonymous writable volumes, emit untrusted logs or allow a
    // registry fallback. Numeric UID and default seccomp are independent of image USER.
    signal.throwIfAborted();
    // A client disconnect cannot cancel a daemon-side create. Let it acknowledge
    // the stopped container before teardown, even if the request was revoked.
    // No image code runs before the subsequent abort check and explicit start.
    creating = true;
    const created = await run(cli, [socket, "create", "--name", name, "--pull=never", "--rm", "--interactive",
      "--init", "--network=none", "--ipc=none", "--no-healthcheck", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=64", "--memory=128m",
      "--cpus=0.5", "--ulimit", "nofile=256:256", "--log-driver=none", "--stop-timeout=1", image],
      { ...options, timeout:15000, maxBuffer:4096, killSignal:"SIGKILL" });
    confirmed = true;
    const id = created.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error();
    signal.throwIfAborted();
    const child = spawn(cli, [socket, "start", "--attach", "--interactive", id],
      { ...options, stdio:["pipe", "pipe", "ignore"] });
    const stop = () => { child.stdin.destroy(); child.stdout.destroy(); child.kill("SIGKILL"); };
    disconnect = stop;
    child.on("error", stop);
    child.stdin.on("error", stop);
    signal.addEventListener("abort", stop, { once:true });
    const reader = child.stdout[Symbol.asyncIterator]();
    try {
      return await runSession(async request => {
        signal.throwIfAborted();
        if (child.stdin.destroyed || !child.stdin.writable) throw Error();
        child.stdin.write(JSON.stringify({ jsonrpc:"2.0", ...request }) + "\n");
        if (request.id === undefined) return;
        const chunks: Buffer[] = [];
        let size = 0;
        while (true) {
          const { value, done } = await reader.next();
          if (done || !Buffer.isBuffer(value)) throw Error();
          size += value.byteLength;
          if (size > limit + 1) throw Error();
          const end = value.indexOf(10);
          chunks.push(value);
          if (end === -1) continue;
          if (end !== value.length - 1) throw Error();
          const bytes = Buffer.concat(chunks, size).subarray(0, -1);
          return JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(bytes));
        }
      });
    } finally {
      // Keep stdin open while removing the container. Closing it first can
      // race an EOF-driven AutoRemove with forced cleanup.
      signal.removeEventListener("abort", stop);
    }
  } finally {
    try {
      // Do not reuse the aborted request signal for teardown. Auto-removal may
      // have won the race on EOF. Any other error suppresses the result.
      if (creating) await run(cli, [socket, "rm", "--force", "--volumes", name], { ...options, timeout:3000, maxBuffer:4096, killSignal:"SIGKILL" });
    } catch {
      // AutoRemove can already be running. Require actual disappearance.
      const deadline = performance.now() + 3000;
      for (;;) {
        const result = await run(cli, [socket, "container", "ls", "--all", "--quiet", "--filter", "name=^/" + name + "$"],
          { ...options, timeout:1000, maxBuffer:4096, killSignal:"SIGKILL" });
        if (result.stdout.trim()) {
          if (!confirmed) {
            await run(cli, [socket, "rm", "--force", "--volumes", name],
              { ...options, timeout:3000, maxBuffer:4096, killSignal:"SIGKILL" });
            break;
          }
          if (performance.now() >= deadline) throw Error();
        } else if (confirmed || performance.now() >= deadline) break;
        await Bun.sleep(150);
      }
    } finally { active--; disconnect?.(); }
  }
}
