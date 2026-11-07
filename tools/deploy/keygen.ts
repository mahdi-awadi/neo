/**
 * Make the per-host deploy key (ADR-0095, spec §5.3): `bun tools/deploy/keygen.ts <host> [--dir <ssh dir>]`.
 * Writes <dir>/neo-deploy-<host> (0600; the folder 0700) and prints ONLY the public line. Refuses to overwrite.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { NAME_RE } from "../../src/engine/deploy-protocol";

export type Keygen = { ok: true; keyPath: string; publicLine: string } | { ok: false; error: string };

const sshKeygen = (argv: string[]): number => Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" }).exitCode ?? 1;

export function keygen(host: string, dir: string, run: (argv: string[]) => number = sshKeygen): Keygen {
  if (!NAME_RE.test(host)) return { ok: false, error: "host must match the config name rule" };
  const keyPath = join(dir, `neo-deploy-${host}`);
  if (existsSync(keyPath) || existsSync(`${keyPath}.pub`)) return { ok: false, error: `refusing to overwrite ${keyPath}` };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const comment = `neo-engine@${hostname()}-${host}`;
  if (run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath]) !== 0) return { ok: false, error: "ssh-keygen failed" };
  chmodSync(keyPath, 0o600);
  return { ok: true, keyPath, publicLine: readFileSync(`${keyPath}.pub`, "utf8").trim() };
}

export function main(args: string[]): number {
  const host = args[0];
  const i = args.indexOf("--dir");
  const dir = i >= 0 ? args[i + 1] : join(homedir(), ".ssh");
  if (!host || host.startsWith("--") || !dir) { console.error("usage: keygen.ts <host> [--dir <ssh dir>]"); return 64; }
  const r = keygen(host, dir);
  if (!r.ok) { console.error(r.error); return 1; }
  console.error(`key written: ${r.keyPath} (the private part stays on this host)`);
  console.log(r.publicLine);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
