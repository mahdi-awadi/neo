import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const capability = "neo-security-docker-routing-v1";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-routing-protocol-")); roots.push(root);
  const repo = join(root, "repo"), kit = join(root, "kit"), bin = join(root, "bin"), config = join(root, "config");
  for (const dir of [join(repo, ".security"), bin, config]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  cpSync(join(import.meta.dir, "../tools/security"), kit, { recursive: true });
  writeFileSync(join(repo, ".security/config.json"), "{}"); writeFileSync(join(repo, "a.ts"), "safe");
  expect(Bun.spawnSync(["git", "init", "--template=", repo]).exitCode).toBe(0);
  const log = join(root, "docker.log");
  writeFileSync(join(bin, "docker"), `#!/bin/bash
# Scanner subprocesses share this log. Append the arguments and newline in one write.
printf -v record '%s\\t' "$@"
printf '%s\\n' "$record" >> "$ROUTE_LOG"
case "$*" in
 *" inspect "*) exit 1 ;;
 *"semgrep scan"*) printf '{"results":[]}' ;;
 *" cat "*) printf '[]' ;;
esac
exit 0
`); chmodSync(join(bin, "docker"), 0o700);
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, ROUTE_LOG: log,
    NEO_SECURITY_DOCKER_HOST: "unix:///tmp/validated.sock", NEO_SECURITY_DOCKER_CONFIG: config,
    DOCKER_HOST: "tcp://ambient-prod:2376", DOCKER_CONTEXT: "production", DOCKER_CONFIG: "/ambient/auth" };
  const run = () => Bun.spawnSync(["bash", join(kit, "scan.sh"), "file", repo, join(repo, "a.ts")], { env });
  return { root, repo, kit, config, log, env, run };
}
const oldLib = `sec_warn(){ echo "$*" >&2; }
sec_have_docker(){ docker info; }
`;
test("concurrent scanner calls each leave one complete routing record", () => {
  const f = fixture();
  const result = Bun.spawnSync(["bash", "-c", 'for i in {1..32}; do "$1" --host demo --config "$i" & done; wait', "bash", join(f.root, "bin", "docker")], { env: f.env });
  expect(result.exitCode).toBe(0);
  const rows = readFileSync(f.log, "utf8").trimEnd().split("\n").map(line => line.trimEnd());
  expect(rows.sort()).toEqual(Array.from({ length: 32 }, (_, i) => `--host\tdemo\t--config\t${i + 1}`).sort());
});

test("engine scan rejects old, missing and unsupported libraries before any Docker call", () => {
  for (const library of [oldLib, null, `${oldLib}\nSEC_DOCKER_ROUTING_CAPABILITY=unsupported; docker(){ command docker "$@"; }`,
    `${oldLib}\nSEC_DOCKER_ROUTING_CAPABILITY=${capability}`]) {
    const f = fixture();
    if (library === null) rmSync(join(f.kit, "lib.sh")); else writeFileSync(join(f.kit, "lib.sh"), library);
    // Neither an exported marker nor an inherited shell wrapper can establish this handshake.
    f.env.SEC_DOCKER_ROUTING_CAPABILITY = capability;
    f.env["BASH_FUNC_docker%%"] = '() { command docker "$@"; }';
    expect(f.run().exitCode).not.toBe(0);
    expect(existsSync(f.log)).toBe(false);
  }
});
test("presence of either authority key requires both nonempty validated values", () => {
  for (const state of ["host-only", "config-only", "host-empty", "config-empty", "both-empty"]) {
    const f = fixture();
    if (state === "host-only") delete f.env.NEO_SECURITY_DOCKER_CONFIG;
    if (state === "config-only") delete f.env.NEO_SECURITY_DOCKER_HOST;
    if (state === "host-empty" || state === "both-empty") f.env.NEO_SECURITY_DOCKER_HOST = "";
    if (state === "config-empty" || state === "both-empty") f.env.NEO_SECURITY_DOCKER_CONFIG = "";
    expect(f.run().exitCode).not.toBe(0); expect(existsSync(f.log)).toBe(false);
  }
});
test("updated library captures explicit routing for every scan call despite later authority mutation", () => {
  const f = fixture();
  const lib = join(f.kit, "lib.sh");
  writeFileSync(lib, `${readFileSync(lib, "utf8")}\nNEO_SECURITY_DOCKER_HOST=unix:///tmp/changed.sock\nNEO_SECURITY_DOCKER_CONFIG=/ambient/auth\n`);
  expect(f.run().exitCode).toBe(0);
  const calls = readFileSync(f.log, "utf8").trim().split("\n").map(line => line.trim().split("\t"));
  expect(calls.length).toBeGreaterThan(5);
  for (const call of calls) expect(call.slice(0, 4)).toEqual(["--host", "unix:///tmp/validated.sock", "--config", f.config]);
});
test("routing capability is local shell state and legacy calls keep their defaults", () => {
  const f = fixture();
  f.env.SEC_DOCKER_ROUTING_CAPABILITY = "forged";
  f.env.SEC_DOCKER_HOST = "unix:///tmp/inherited.sock";
  f.env.SEC_DOCKER_CONFIG = "/ambient/auth";
  const result = Bun.spawnSync(["bash", "-c", 'source "$1"; [[ "$SEC_DOCKER_ROUTING_CAPABILITY" == "$2" ]] || exit 3; bash -c \'[[ ! -v SEC_DOCKER_ROUTING_CAPABILITY && ! -v SEC_DOCKER_HOST && ! -v SEC_DOCKER_CONFIG ]]\'', "bash", join(f.kit, "lib.sh"), capability], { env: f.env });
  expect(result.exitCode).toBe(0);
  delete f.env.NEO_SECURITY_DOCKER_HOST; delete f.env.NEO_SECURITY_DOCKER_CONFIG;
  writeFileSync(join(f.kit, "lib.sh"), `${oldLib}\nsec_have_docker(){ docker info; exit 0; }`);
  expect(f.run().exitCode).toBe(0);
  expect(readFileSync(f.log, "utf8").trim()).toBe("info");
});
