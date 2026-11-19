// Plan v2 Q.4 / W8 (ADR-0120 amendment 4): the launch facts W8 placement reads are real, cached, fail-closed probes.
// A one-slot project runs no probe at all (today's path); no test touches a real Docker or Git.
import { describe, expect, test } from "bun:test";
import { createLaunchProbes, NO_LAUNCH_FACTS } from "../src/engine/launch-probes";
import { readParallelCfg } from "../src/engine/parallel-cfg";
import type { ExecutorPathFacts } from "../src/engine/main-check-executor";
import type { RunCommandResult } from "../src/engine/run-command";

const image = `ghcr.io/neo/checks@sha256:${"a".repeat(64)}`;
const sha = "b".repeat(40);
const ok = (stdout: string): RunCommandResult => ({ exit: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 });
const fail: RunCommandResult = { exit: 1, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
const socket: ExecutorPathFacts = { realPath: "/run/neo/docker.sock", kind: "socket", ownerTrusted: true, workerWritable: false };
const full = { localDockerHost: "unix:///run/neo/docker.sock", ownedRoot: "/var/lib/neo/w8", gitBinary: "/usr/bin/git", dockerBinary: "/usr/bin/docker",
  dockerConfigDir: "/var/lib/neo/docker", gitHome: "/var/lib/neo/git-home", checkImages: { p: image }, probeTtlMs: 1000 };

function fixture(o: { raw?: Record<string, unknown>; slots?: Record<string, number>; run?: (argv: string[]) => RunCommandResult; sealed?: boolean; accepted?: boolean; socket?: ExecutorPathFacts | undefined } = {}) {
  let now = 100;
  const calls: { argv: string[]; env?: Record<string, string>; replaceEnv?: boolean }[] = [];
  const cfg = readParallelCfg(o.raw ?? full, () => {});
  const probes = createLaunchProbes({
    cfg, slots: (project) => (o.slots ?? { p: 2 })[project] ?? 1, sealedProfile: () => o.sealed ?? false, acceptedPolicy: () => o.accepted ?? true,
    pathFacts: async () => ("socket" in o ? o.socket : socket), now: () => now,
    run: async (argv, opts) => {
      calls.push({ argv, env: opts.env, replaceEnv: opts.replaceEnv });
      if (o.run) return o.run(argv);
      if (argv.includes("rev-parse")) return ok(`${sha}\n`);
      if (argv.includes("version")) return ok("27.0.1\n");
      if (argv.includes("inspect")) return ok(JSON.stringify([{ RepoDigests: [image] }]));
      return fail;
    },
  });
  return { probes, calls, tick: (ms: number) => { now += ms; } };
}

describe("launch probes", () => {
  test("a one-slot project runs no probe and reads today's all-false facts", async () => {
    const f = fixture({ slots: {} });
    expect(f.probes.facts("p", "/p")).toEqual(NO_LAUNCH_FACTS);
    await f.probes.settled();
    expect(f.calls).toEqual([]);
  });

  test("before the first probe ends every probed fact is false; after it, the facts are the probe's", async () => {
    const f = fixture({ sealed: true });
    expect(f.probes.facts("p", "/p")).toEqual({ ...NO_LAUNCH_FACTS, sealedProfileAvailable: true, frozenChecksAvailable: true });
    await f.probes.settled();
    expect(f.probes.facts("p", "/p")).toEqual({ gitAvailable: true, sealedProfileAvailable: true, localExecutorAvailable: true,
      dockerAvailable: true, checkImageLocal: true, frozenChecksAvailable: true });
    // Exact engine environment, the explicit endpoint, never a pull.
    expect(f.calls.every((c) => c.replaceEnv === true)).toBe(true);
    expect(f.calls.map((c) => c.argv.join(" "))).toEqual([
      `/usr/bin/git --no-optional-locks -C /p rev-parse --verify --quiet HEAD^{commit}`,
      `/usr/bin/docker --host unix:///run/neo/docker.sock --config /var/lib/neo/docker version --format {{.Server.Version}}`,
      `/usr/bin/docker --host unix:///run/neo/docker.sock --config /var/lib/neo/docker image inspect -- ${image}`,
    ]);
    expect(f.calls.some((c) => c.argv.includes("pull"))).toBe(false);
    expect(f.calls.some((c) => Object.hasOwn(c.env ?? {}, "DOCKER_HOST"))).toBe(false);
  });

  test("cached for probeTtlMs, re-probed from half of it on a read, false once older than it (single flight)", async () => {
    const f = fixture();
    f.probes.facts("p", "/p"); f.probes.facts("p", "/p");
    await f.probes.settled();
    expect(f.calls).toHaveLength(3);
    f.tick(400); expect(f.probes.facts("p", "/p").dockerAvailable).toBe(true);
    expect(f.calls).toHaveLength(3);
    // From half the time to live: the cached fact still serves, and one new probe runs.
    f.tick(200); expect(f.probes.facts("p", "/p").dockerAvailable).toBe(true);
    f.probes.facts("p", "/p");
    await f.probes.settled();
    expect(f.calls).toHaveLength(6);
    // Not read for longer than the time to live: false until the new probe ends.
    f.tick(1100); expect(f.probes.facts("p", "/p").dockerAvailable).toBe(false);
    await f.probes.settled();
    expect(f.calls).toHaveLength(9);
    expect(f.probes.facts("p", "/p").dockerAvailable).toBe(true);
  });

  test("fail closed: unset host settings, an untrusted socket, a down daemon, a missing or foreign image, a throw", async () => {
    const unset = fixture({ raw: { checkImages: { p: image } } });
    unset.probes.facts("p", "/p"); await unset.probes.settled();
    expect(unset.probes.facts("p", "/p")).toMatchObject({ gitAvailable: false, localExecutorAvailable: false, dockerAvailable: false, checkImageLocal: false });
    expect(unset.calls).toEqual([]);

    const foreign = fixture({ socket: { ...socket, workerWritable: true } });
    foreign.probes.facts("p", "/p"); await foreign.probes.settled();
    expect(foreign.probes.facts("p", "/p")).toMatchObject({ gitAvailable: true, localExecutorAvailable: false, dockerAvailable: false, checkImageLocal: false });

    const down = fixture({ run: (argv) => (argv.includes("rev-parse") ? ok(`${sha}\n`) : fail) });
    down.probes.facts("p", "/p"); await down.probes.settled();
    expect(down.probes.facts("p", "/p")).toMatchObject({ localExecutorAvailable: true, dockerAvailable: false, checkImageLocal: false });

    const other = fixture({ run: (argv) => argv.includes("inspect") ? ok(JSON.stringify([{ RepoDigests: ["ghcr.io/x/y@sha256:" + "c".repeat(64)] }])) : argv.includes("version") ? ok("27\n") : ok(`${sha}\n`) });
    other.probes.facts("p", "/p"); await other.probes.settled();
    expect(other.probes.facts("p", "/p")).toMatchObject({ dockerAvailable: true, checkImageLocal: false });

    const noImage = fixture({ raw: { ...full, checkImages: {} } });
    noImage.probes.facts("p", "/p"); await noImage.probes.settled();
    expect(noImage.probes.facts("p", "/p")).toMatchObject({ dockerAvailable: true, checkImageLocal: false });
    expect(noImage.calls.some((c) => c.argv.includes("inspect"))).toBe(false);

    const throws = fixture({ run: () => { throw Error("spawn"); } });
    throws.probes.facts("p", "/p"); await throws.probes.settled();
    expect(throws.probes.facts("p", "/p")).toMatchObject({ gitAvailable: false, dockerAvailable: false, checkImageLocal: false });
  });

  test("sealed profile and frozen checks are read live: no runtime producer = false, no accepted policy = false", async () => {
    const f = fixture({ sealed: false, accepted: false });
    f.probes.facts("p", "/p"); await f.probes.settled();
    expect(f.probes.facts("p", "/p")).toMatchObject({ sealedProfileAvailable: false, frozenChecksAvailable: false, dockerAvailable: true });
  });
});
