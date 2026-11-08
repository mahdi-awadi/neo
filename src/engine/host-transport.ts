// The only way to a remote deploy host (W5 spec 3.4 and 5.3, ADR-0095). It builds an OpenSSH argv (an array, never a
// shell string), runs it through the engine's one command runner, and turns every outcome into a typed result.
// Fail closed: a bad key, a host-key mismatch, a timeout or unparseable output is a typed error, never a success.
import { mkdirSync, statSync, writeFileSync, chmodSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { DeploySshCfg } from "./deploy-cfg";
import { encodeCommand, parseResponse, PROTOCOL, type RequestOf, type ShimResponse, type Verb } from "./deploy-protocol";
import type { HostEntry } from "./deploy-types";
import type { runCommand } from "./run-command";

export type TransportError =
  | { kind: "key"; detail: string } | { kind: "host_key"; detail: string } | { kind: "spawn"; detail: string }
  | { kind: "timeout"; detail: string } | { kind: "ssh"; detail: string; exit: number | null }
  | { kind: "protocol"; detail: string };
export type CallResult = { ok: true; res: ShimResponse } | { ok: false; error: TransportError };
export interface HostTransport { call<V extends Verb>(host: HostEntry, verb: V, req: RequestOf<V>): Promise<CallResult> }

/** One `host_call` event: never the payload. */
export interface HostCallEvent { host: string; verb: Verb; opId: string; ok: boolean; ms: number; exit: number | null; error?: TransportError["kind"] }

const SSH_BIN = "ssh";

function sshOf(host: HostEntry): NonNullable<HostEntry["ssh"]> {
  if (!host.ssh) throw new Error(`host ${host.name} has no ssh entry`);
  return host.ssh;
}

/** The exact ssh argv of spec 5.3. `command` is the forced-command text "neo-deploy/1 <verb> <base64url>". */
export function sshArgv(host: HostEntry, knownHostsFile: string, command: string, cfg: DeploySshCfg): string[] {
  const s = sshOf(host);
  const tokens = command.split(" ");
  if (tokens.length !== 3 || tokens[0] !== PROTOCOL) throw new Error("command is not a neo-deploy request");
  return [
    SSH_BIN, "-F", "/dev/null", "-i", s.key,
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHostsFile}`, "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", `ConnectTimeout=${cfg.connectTimeoutSec}`, "-o", `ServerAliveInterval=${cfg.serverAliveSec}`, "-o", "ServerAliveCountMax=2",
    "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "RequestTTY=no", "-o", "UpdateHostKeys=no",
    "-p", String(s.port), `${s.user}@${s.address}`, ...tokens,
  ];
}

const addrPort = (address: string, port: number): string => (port === 22 ? address : `[${address}]:${port}`);

/** known_hosts text: the pinned key for the ssh address, plus one line per distinct extra address. */
export function knownHostsLine(host: HostEntry): string {
  const s = sshOf(host);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const a of [s.address, ...host.addresses]) {
    if (!a || seen.has(a)) continue;
    seen.add(a);
    lines.push(`${addrPort(a, s.port)} ${s.hostKey}`);
  }
  return lines.join("\n");
}

export interface SkippedHost { host: string; why: string }

/** Writes `<dir>/<host name>` for every remote host. A name that is not safe as a file name (or a file that cannot be
 *  written) skips THAT host with one report; the other hosts are still written. The skipped hosts are returned. */
export function writeKnownHosts(dir: string, hosts: readonly HostEntry[], report?: (s: SkippedHost) => void): SkippedHost[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const skipped: SkippedHost[] = [];
  for (const h of hosts) {
    if (h.local || !h.ssh) continue;
    try {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(h.name)) throw new Error(`host name not safe for a file name: ${h.name}`);
      const file = join(dir, h.name);
      writeFileSync(file, `${knownHostsLine(h)}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (err) {
      const s = { host: h.name, why: err instanceof Error ? err.message : String(err) };
      skipped.push(s);
      try { report?.(s); } catch { /* a failing report does not stop the other hosts */ }
    }
  }
  return skipped;
}

/** The key must be a regular file, owned by the engine's user, with no group or other bits. */
export function checkKeyFile(path: string, engineUid: number, stat: (p: string) => Stats = statSync): { ok: true } | { ok: false; why: string } {
  let st: Stats;
  try {
    st = stat(path);
  } catch {
    return { ok: false, why: "key file is missing" };
  }
  if (!st.isFile()) return { ok: false, why: "key is not a regular file" };
  if ((st.mode & 0o077) !== 0) return { ok: false, why: "key has group or other permissions" };
  if (st.uid !== engineUid) return { ok: false, why: "key is owned by another user" };
  return { ok: true };
}

export function sshTransport(d: {
  run: typeof runCommand; cfg: DeploySshCfg; knownHostsDir: string; engineUid: number; record: (e: HostCallEvent) => void;
}): HostTransport {
  return {
    async call<V extends Verb>(host: HostEntry, verb: V, req: RequestOf<V>): Promise<CallResult> {
      const t0 = Date.now();
      const opId = (req as { opId: string }).opId;
      let exit: number | null = null;
      const done = (error: TransportError): CallResult => {
        d.record({ host: host.name, verb, opId, ok: false, ms: Date.now() - t0, exit, error: error.kind });
        return { ok: false, error };
      };
      try {
        if (!host.ssh) return done({ kind: "spawn", detail: "host has no ssh entry" });
        const key = checkKeyFile(host.ssh.key, d.engineUid);
        if (!key.ok) return done({ kind: "key", detail: key.why });
        const argv = sshArgv(host, join(d.knownHostsDir, host.name), encodeCommand(verb, req), d.cfg);
        // runCommand's own env is an allow-list (no agent vars); we add nothing, and drop the agent vars if it ever carries them.
        const env: Record<string, string> = {};
        const r = await d.run(argv, { cwd: "/", timeoutMs: d.cfg.callTimeoutMs, maxOutputChars: d.cfg.maxResponseChars + 1, env });
        exit = r.exit;
        if (r.spawnError) return done({ kind: "spawn", detail: r.spawnError });
        if (r.timedOut) return done({ kind: "timeout", detail: `no answer in ${d.cfg.callTimeoutMs} ms` });
        if (/host key verification failed|remote host identification has changed/i.test(r.stderr)) {
          return done({ kind: "host_key", detail: "host key verification failed" });
        }
        if (r.exit === 255) return done({ kind: "ssh", detail: "ssh failed to connect", exit: 255 });
        if (r.truncated) return done({ kind: "protocol", detail: "output over the cap" });
        const p = parseResponse(r.stdout, verb, opId, d.cfg.maxResponseChars);
        if (!p.ok) return done(r.exit !== 0 ? { kind: "ssh", detail: `exit ${r.exit}: ${p.error}`, exit: r.exit } : { kind: "protocol", detail: p.error });
        d.record({ host: host.name, verb, opId, ok: p.res.ok, ms: Date.now() - t0, exit });
        return { ok: true, res: p.res };
      } catch (err) {
        return done({ kind: "spawn", detail: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}

/** A scripted transport for other tasks' tests. It records every call (never the payload). */
export function fakeTransport(
  script: (host: HostEntry, verb: Verb, req: unknown) => CallResult | Promise<CallResult>,
): HostTransport & { calls: Array<{ host: string; verb: Verb; opId: string }> } {
  const calls: Array<{ host: string; verb: Verb; opId: string }> = [];
  return {
    calls,
    async call(host, verb, req) {
      calls.push({ host: host.name, verb, opId: (req as { opId: string }).opId });
      return script(host, verb, req);
    },
  };
}
