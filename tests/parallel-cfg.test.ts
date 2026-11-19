// W8 Task 1: pure dormant config, without loading runtime files or starting workers.
import { expect, test } from "bun:test";
import { readDispatchManyCfg, readParallelCfg, readParallelSlots, type ParallelCfg, DEFAULT_WORKSPACE_TOOLS_CFG } from "../src/engine/parallel-cfg";

const collect = () => { const warnings: string[] = []; return { warnings, warn: (m: string) => warnings.push(m) }; };
const parallelDefaults: ParallelCfg = {
  maxSlotsPerProject: 8, portRange: [40000, 49999], portsPerSlot: 4, recoveryFinalizationsPerPass: 100, recoveryConsumersPerPass: 100, maxBundleBytes: 268435456,
  tools: { ...DEFAULT_WORKSPACE_TOOLS_CFG }, checkImages: {},
  checkResources: { memoryMb: 1024, cpus: 1, pids: 256, tmpMb: 256 }, controlTimeoutMs: 30000, maxOutputChars: 1048576, probeTtlMs: 60000,
};
const batchBounds = { reconcileBatchesPerPass: 100, maxContinuationDepth: 1000, maxEvidenceRefsPerChild: 20, maxChildEvidenceChars: 2000 };
const batchDefaults = { ...batchBounds, enabled: false, maxChildren: 8, requestKeyMaxChars: 128, maxBriefChars: 16000, maxEvidenceChars: 24000 };
const image = `ghcr.io/neo/checks@sha256:${"a".repeat(64)}`;

test("defaults preserve one slot and no batch capability", () => {
  const { warnings, warn } = collect();
  for (const raw of [undefined, {}]) {
    const cfg = readParallelCfg(raw, warn);
    expect(cfg).toEqual(parallelDefaults);
    expect(readParallelSlots(raw, cfg, warn)).toEqual({});
    expect(readDispatchManyCfg(raw, warn)).toEqual(batchDefaults);
  }
  expect(warnings).toEqual([]);
});

test("valid explicit config preserves independent fields and slots including one", () => {
  const { warnings, warn } = collect();
  const cfg = readParallelCfg({ maxSlotsPerProject: 3, portRange: [41000, 41100], portsPerSlot: 2,
    checkImages: { neo: image }, checkResources: { memoryMb: 512, cpus: 0.5, pids: 64, tmpMb: 128 } }, warn);
  expect(cfg).toEqual({ maxSlotsPerProject: 3, portRange: [41000, 41100], portsPerSlot: 2, recoveryFinalizationsPerPass: 100, recoveryConsumersPerPass: 100,
    maxBundleBytes: 268435456, tools: { ...DEFAULT_WORKSPACE_TOOLS_CFG },
    checkImages: { neo: image }, checkResources: { memoryMb: 512, cpus: 0.5, pids: 64, tmpMb: 128 }, controlTimeoutMs: 30000, maxOutputChars: 1048576, probeTtlMs: 60000 });
  expect(readParallelSlots({ neo: 3, other: 1 }, cfg, warn)).toEqual({ neo: 3, other: 1 });
  expect(readDispatchManyCfg({ enabled: true, maxChildren: 2, requestKeyMaxChars: 32, maxBriefChars: 1000, maxEvidenceChars: 2000 }, warn))
    .toEqual({ ...batchBounds, enabled: true, maxChildren: 2, requestKeyMaxChars: 32, maxBriefChars: 1000, maxEvidenceChars: 2000 });
  expect(warnings).toEqual([]);
});

test("invalid values never enable concurrency: counts default per field with one warning", () => {
  const badCounts = [true, false, "2", 1.5, 0, -1, Infinity, -Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, null, [], {}];
  for (const value of badCounts) {
    for (const field of ["maxSlotsPerProject", "portsPerSlot"] as const) {
      const { warnings, warn } = collect();
      expect(readParallelCfg({ [field]: value }, warn)).toEqual(parallelDefaults);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`parallel.${field}`);
    }
    for (const field of ["maxChildren", "requestKeyMaxChars", "maxBriefChars", "maxEvidenceChars", "reconcileBatchesPerPass", "maxContinuationDepth", "maxEvidenceRefsPerChild", "maxChildEvidenceChars"] as const) {
      const { warnings, warn } = collect();
      expect(readDispatchManyCfg({ [field]: value }, warn)).toEqual(batchDefaults);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`dispatchMany.${field}`);
    }
    const { warnings, warn } = collect();
    expect(readParallelSlots({ neo: value }, readParallelCfg(undefined, warn), warn)).toEqual({ neo: 1 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parallelSlots");
  }
  const { warnings, warn } = collect();
  expect(readParallelSlots({ neo: 9 }, readParallelCfg(undefined, warn), warn)).toEqual({ neo: 1 });
  expect(warnings).toHaveLength(1);
});

test("invalid switch values cannot enable batches", () => {
  for (const enabled of ["true", 1, {}, [], null]) {
    const { warnings, warn } = collect();
    expect(readDispatchManyCfg({ enabled }, warn)).toEqual(batchDefaults);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("dispatchMany.enabled");
  }
});

test("recovery finalizations per pass defaults to 100 and validates positive safe integer pacing", () => {
  const { warnings, warn } = collect();
  for (const raw of [undefined, {}, { recoveryFinalizationsPerPass: undefined }]) {
    expect(readParallelCfg(raw, warn)).toEqual(parallelDefaults);
  }
  for (const value of [1, 25, 100, Number.MAX_SAFE_INTEGER]) {
    expect(readParallelCfg({ recoveryFinalizationsPerPass: value }, warn))
      .toEqual({ ...parallelDefaults, recoveryFinalizationsPerPass: value });
  }
  expect(warnings).toEqual([]);
  for (const value of [true, false, "PRIVATE_CREDENTIAL", "100", 0, -1, 1.5, Infinity, -Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, null, [], {}]) {
    const invalid = collect();
    expect(readParallelCfg({ recoveryFinalizationsPerPass: value }, invalid.warn)).toEqual(parallelDefaults);
    expect(invalid.warnings).toHaveLength(1);
    expect(invalid.warnings[0]).toContain("parallel.recoveryFinalizationsPerPass");
    expect(invalid.warnings[0]).toContain("using the default");
    expect(invalid.warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
  }
});

test("port range validation warns once, but a too-small pool remains a launch refusal", () => {
  for (const portRange of [[49999, 40000], [1023, 40000], [40000, 65536], [40000.5, 49999], [40000], [40000, 49999, 50000], [true, 49999], "40000-49999", null]) {
    const { warnings, warn } = collect();
    expect(readParallelCfg({ portRange }, warn)).toEqual(parallelDefaults);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parallel.portRange");
  }
  const { warnings, warn } = collect();
  expect(readParallelCfg({ portRange: [1024, 1024], portsPerSlot: 4 }, warn).portRange).toEqual([1024, 1024]);
  expect(readParallelCfg({ portRange: [65535, 65535] }, warn).portRange).toEqual([65535, 65535]);
  expect(warnings).toEqual([]);
});

test("check images require fully qualified digests and warnings never echo secrets or project keys", () => {
  const marker = "PRIVATE_CREDENTIAL";
  const invalidImages = ["bun", "bun:latest", `checks@sha256:${"a".repeat(64)}`, `ghcr.io/neo/checks:latest@sha256:${"a".repeat(64)}`,
    `https://ghcr.io/neo/checks@sha256:${"a".repeat(64)}`, `user:${marker}@ghcr.io/neo/checks@sha256:${"a".repeat(64)}`,
    `ghcr.io/neo/checks@sha256:${"A".repeat(64)}`, `ghcr.io/neo/checks@sha256:${"a".repeat(63)}`,
    `${image}\n`, `ghcr.io/../checks@sha256:${"a".repeat(64)}`, null, true, {}];
  for (const value of invalidImages) {
    const { warnings, warn } = collect();
    expect(readParallelCfg({ checkImages: { [marker]: value, valid: image } }, warn).checkImages).toEqual({ valid: image });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parallel.checkImages");
    expect(warnings[0]).not.toContain(marker);
    expect(warnings[0]).not.toContain("ghcr.io");
  }
  const { warnings, warn } = collect();
  for (const host of ["docker.io", "registry.example.com:5000", "localhost:5000"]) {
    const ref = `${host}/org/checks@sha256:${"0".repeat(64)}`;
    expect(readParallelCfg({ checkImages: { neo: ref } }, warn).checkImages).toEqual({ neo: ref });
  }
  expect(warnings).toEqual([]);
});

test("invalid check resources cannot remove bounds and valid siblings remain", () => {
  for (const field of ["memoryMb", "cpus", "pids", "tmpMb"] as const) {
    const bad = [0, -1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1", true, null, {}, []];
    if (field !== "cpus") bad.push(1.5);
    for (const value of bad) {
      const { warnings, warn } = collect();
      const cfg = readParallelCfg({ checkResources: { [field]: value }, maxSlotsPerProject: 2 }, warn);
      expect(cfg.checkResources).toEqual(parallelDefaults.checkResources);
      expect(cfg.maxSlotsPerProject).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`parallel.checkResources.${field}`);
    }
  }
});

test("malformed blocks warn once without their raw value", () => {
  for (const raw of [null, false, 2, "PRIVATE_CREDENTIAL", []]) {
    const checks = [
      { field: "parallel", run: (warn: (m: string) => void) => readParallelCfg(raw, warn), expected: parallelDefaults },
      { field: "dispatchMany", run: (warn: (m: string) => void) => readDispatchManyCfg(raw, warn), expected: batchDefaults },
      { field: "parallelSlots", run: (warn: (m: string) => void) => readParallelSlots(raw, readParallelCfg(undefined, warn), warn), expected: {} },
      { field: "parallel.checkImages", run: (warn: (m: string) => void) => readParallelCfg({ checkImages: raw }, warn), expected: parallelDefaults },
      { field: "parallel.checkResources", run: (warn: (m: string) => void) => readParallelCfg({ checkResources: raw }, warn), expected: parallelDefaults },
    ];
    for (const { field, run, expected } of checks) {
      const { warnings, warn } = collect();
      expect(run(warn)).toEqual(expected);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(field);
      expect(warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
    }
  }
});

test("results are independent objects and map keys cannot mutate prototypes", () => {
  const { warnings, warn } = collect();
  const first = readParallelCfg(undefined, warn);
  first.portRange[0] = 1;
  first.checkResources.memoryMb = 0;
  first.checkImages.neo = image;
  expect(readParallelCfg(undefined, warn)).toEqual(parallelDefaults);
  const cfg = readParallelCfg(undefined, warn);
  const raw = JSON.parse('{"__proto__":2,"constructor":1}');
  const slots = readParallelSlots(raw, cfg, warn);
  expect(Object.hasOwn(slots, "__proto__")).toBe(true);
  expect(slots["__proto__"]).toBe(2);
  expect(Object.getPrototypeOf(slots)).toBe(Object.prototype);
  expect(warnings).toEqual([]);
});


test("Docker endpoint requires an explicit exact local Unix URI without ambient authority", () => {
  for (const endpoint of ["unix:///var/run/docker.sock", "unix:///run/user/1000/docker.sock"]) {
    const { warnings, warn } = collect();
    expect(readParallelCfg({ localDockerHost: endpoint }, warn).localDockerHost).toBe(endpoint);
    expect(warnings).toEqual([]);
  }
  expect(readParallelCfg(undefined, () => {}).localDockerHost).toBeUndefined();
  for (const value of [null, true, 1, {}, [], "", "PRIVATE_CREDENTIAL", "tcp://localhost:2375", "ssh://user@host", "default",
    "unix://localhost/run/docker.sock", "unix:///run/docker.sock?token=PRIVATE_CREDENTIAL", "unix:///run/docker.sock#fragment",
    "unix:///run/%2fescape.sock", "unix:///run/../docker.sock", "unix:///run/./docker.sock", "unix:////run/docker.sock",
    "unix:///run//docker.sock", "unix:///run/docker.sock/", "unix:///run/docker.sock\n", "unix:///run/docker.sock\0", "unix:///run/docker sock"]) {
    const { warnings, warn } = collect();
    expect(readParallelCfg({ localDockerHost: value }, warn)).toEqual(parallelDefaults);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parallel.localDockerHost");
    expect(warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
  }
});

test("bundle and tool limits remain bounded independently and never echo invalid input", () => {
  const { warnings, warn } = collect();
  expect(readParallelCfg({ maxBundleBytes: 123, tools: { maxFileBytes: 456, maxSearchHits: 7 } }, warn))
    .toEqual({ ...parallelDefaults, maxBundleBytes: 123, tools: { ...DEFAULT_WORKSPACE_TOOLS_CFG, maxFileBytes: 456, maxSearchHits: 7 } });
  expect(warnings).toEqual([]);
  for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, null, true, "PRIVATE_CREDENTIAL", {}, []]) {
    for (const field of ["maxBundleBytes", "maxFileBytes", "maxSearchHits"]) {
      const invalid = collect();
      const raw = field === "maxBundleBytes" ? { [field]: value } : { tools: { [field]: value } };
      expect(readParallelCfg(raw, invalid.warn)).toEqual(parallelDefaults);
      expect(invalid.warnings).toHaveLength(1);
      expect(invalid.warnings[0]).toContain(field);
      expect(invalid.warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
    }
  }
  const a = readParallelCfg(undefined, () => {});
  a.tools.maxFileBytes = 1;
  expect(readParallelCfg(undefined, () => {})).toEqual(parallelDefaults);
  for (const value of [null, true, [], "PRIVATE_CREDENTIAL"]) {
    const invalid = collect();
    expect(readParallelCfg({ tools: value }, invalid.warn)).toEqual(parallelDefaults);
    expect(invalid.warnings).toHaveLength(1);
    expect(invalid.warnings[0]).toContain("parallel.tools");
    expect(invalid.warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
  }
});

test("container identity defaults to the engine and permits only explicit validated rootless mappings", () => {
  const absent = collect();
  expect(readParallelCfg(undefined, absent.warn).containerIdentity).toBeUndefined();
  expect(absent.warnings).toEqual([]);
  for (const identity of [{ uid: 1000, gid: 1000 }, { uid: 0, gid: 0 }, { uid: 4294967294, gid: 4294967294 }]) {
    const { warnings, warn } = collect();
    const parsed = readParallelCfg({ containerIdentity: identity }, warn).containerIdentity;
    expect(parsed).toEqual(identity);
    expect(parsed).not.toBe(identity);
    expect(warnings).toEqual([]);
  }
});

test("invalid container identities stay unset with one sanitized warning", () => {
  for (const invalid of [null, true, false, [], "PRIVATE_CREDENTIAL", {}, { uid: 0 }, { gid: 0 },
    { uid: 0, gid: 0, userns: "host" }, ...[-1, 1.5, NaN, Infinity, 4294967295, "0", null, true].flatMap(value => [{ uid: value, gid: 1000 }, { uid: 1000, gid: value }])]) {
    const { warnings, warn } = collect();
    expect(readParallelCfg({ containerIdentity: invalid }, warn)).toEqual(parallelDefaults);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parallel.containerIdentity");
    expect(warnings[0]).not.toContain("PRIVATE_CREDENTIAL");
    expect(warnings[0]).not.toContain("userns");
  }
});

test('search and facade bounds are independent, sanitized and copied',()=>{
  const positive=['maxSearchEntries','maxSearchBytes','maxSearchArgBytes','maxSearchOutputChars','maxSearchPatternChars',
    'maxOpenSearchFiles','maxSearchBatches','maxHostOpenSearchFiles','maxPathChars','maxPaths','maxHelperPaths','maxCommitMessageChars','maxHelperBriefChars','maxCheckIdChars','maxUrlChars'];
  for(const key of positive) {
    for(const invalid of [0,-1,1.5,Infinity,'PRIVATE_CREDENTIAL']) {
      const warnings:string[]=[];
      expect(readParallelCfg({tools:{[key]:invalid}},message=>warnings.push(message)).tools).toEqual(parallelDefaults.tools);
      expect(warnings).toHaveLength(1);expect(warnings[0]).toContain(key);expect(warnings[0]).not.toContain('PRIVATE_CREDENTIAL');
    }
    expect(readParallelCfg({tools:{[key]:7}},()=>{}).tools).toEqual({...parallelDefaults.tools,[key]:7});
  }
  expect(readParallelCfg({tools:{searchTimeoutMs:0}},()=>{}).tools.searchTimeoutMs).toBe(0);
  for(const invalid of [-1,1.5,Infinity,'PRIVATE_CREDENTIAL']) {
    const warnings:string[]=[];expect(readParallelCfg({tools:{searchTimeoutMs:invalid}},m=>warnings.push(m)).tools).toEqual(parallelDefaults.tools);
    expect(warnings).toHaveLength(1);expect(warnings[0]).not.toContain('PRIVATE_CREDENTIAL');
  }
  for(const invalid of [['../escape'],['/tmp'],['x/y'],['.'],['..'],[42],'PRIVATE_CREDENTIAL']) {
    const warnings:string[]=[];expect(readParallelCfg({tools:{searchExcludeDirs:invalid}},m=>warnings.push(m)).tools.searchExcludeDirs).toEqual(parallelDefaults.tools.searchExcludeDirs);
    expect(warnings).toHaveLength(1);expect(warnings[0]).not.toContain('PRIVATE_CREDENTIAL');
  }
  const raw={tools:{searchExcludeDirs:['vendor','vendor']}};
  const first=readParallelCfg(raw,()=>{});first.tools.searchExcludeDirs.push('later');
  expect(raw.tools.searchExcludeDirs).toEqual(['vendor','vendor']);
  expect(readParallelCfg(undefined,()=>{}).tools.searchExcludeDirs).toEqual(parallelDefaults.tools.searchExcludeDirs);
});

test('public research limits validate independently and preserve zero timeout/redirects',()=>{
  const warnings:string[]=[];
  const cfg=readParallelCfg({tools:{fetchTimeoutMs:0,maxFetchRedirects:0,maxFetchBytes:23,maxFetchAddresses:-1,maxFetchMetadataBytes:0,maxFetchTrustBytes:99,maxFetchOutputChars:44}},message=>warnings.push(message));
  expect(cfg.tools.fetchTimeoutMs).toBe(0);expect(cfg.tools.maxFetchRedirects).toBe(0);expect(cfg.tools.maxFetchBytes).toBe(23);
  expect(cfg.tools.maxFetchAddresses).toBe(DEFAULT_WORKSPACE_TOOLS_CFG.maxFetchAddresses);
  expect(cfg.tools.maxFetchMetadataBytes).toBe(DEFAULT_WORKSPACE_TOOLS_CFG.maxFetchMetadataBytes);
  expect(cfg.tools.maxFetchTrustBytes).toBe(99);expect(cfg.tools.maxFetchOutputChars).toBe(44);expect(warnings).toHaveLength(2);
});

test("consumer recovery pacing defaults independently and rejects invalid counts safely", () => {
  for(const value of [0,-1,1.5,Infinity,"secret",null,Number.MAX_SAFE_INTEGER+1]) {
    const {warnings,warn}=collect();
    expect(readParallelCfg({recoveryConsumersPerPass:value},warn).recoveryConsumersPerPass).toBe(100);
    expect(warnings).toHaveLength(1);expect(warnings[0]).not.toContain("secret");
  }
  expect(readParallelCfg({recoveryConsumersPerPass:1},()=>{}).recoveryConsumersPerPass).toBe(1);
});

test("W8 host paths: absolute normal paths only, unset by default, bad values warn and stay unset", () => {
  const { warnings, warn } = collect();
  const ok = readParallelCfg({ ownedRoot: "/var/lib/neo/w8", gitBinary: "/usr/bin/git", dockerBinary: "/usr/bin/docker",
    dockerConfigDir: "/var/lib/neo/docker", gitHome: "/var/lib/neo/git-home", controlTimeoutMs: 5000, maxOutputChars: 4096, probeTtlMs: 1000 }, warn);
  expect(ok).toMatchObject({ ownedRoot: "/var/lib/neo/w8", gitBinary: "/usr/bin/git", dockerBinary: "/usr/bin/docker",
    dockerConfigDir: "/var/lib/neo/docker", gitHome: "/var/lib/neo/git-home", controlTimeoutMs: 5000, maxOutputChars: 4096, probeTtlMs: 1000 });
  expect(warnings).toEqual([]);
  const bad = readParallelCfg({ ownedRoot: "/", gitBinary: "git", dockerBinary: "/usr/../bin/docker", dockerConfigDir: "/a/", gitHome: 7, probeTtlMs: 0 }, warn);
  for (const key of ["ownedRoot", "gitBinary", "dockerBinary", "dockerConfigDir", "gitHome"]) expect(Object.hasOwn(bad, key)).toBe(false);
  expect(bad.probeTtlMs).toBe(60000);
  expect(warnings).toHaveLength(6);
  expect(warnings.join("\n")).not.toContain("/usr/../bin/docker");
});
