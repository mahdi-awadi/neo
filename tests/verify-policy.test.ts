import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import {
  parseChecksFile, describePolicy, resolvePolicy, policyHash, policyDiff, freezePolicy, realPolicyGit,
  type PolicyGit, type PolicyStore, type ResolvedPolicy,
} from "../src/engine/verify-policy";

const cfg = DEFAULT_VERIFY_CFG;
const EXAMPLE = {
  version: 1,
  setup: [{ name: "install", run: ["bun", "install", "--frozen-lockfile"] }],
  checks: [
    { name: "typecheck", run: ["bunx", "tsc", "--noEmit"] },
    { name: "test", run: "test", timeoutMs: 1_800_000 },
  ],
  paths: { tests: ["tests/**", "**/*.test.ts"], docs: ["docs/**", "**/*.md"] },
  dependsOn: ["tsconfig.json"],
};

/** In-memory PolicyGit: files keyed by path (same for every sha). */
function fakeGit(files: Record<string, string>): PolicyGit {
  return {
    show: (_f, _s, p) => files[p],
    ls: (_f, _s, globs) => Object.keys(files).filter((p) => globs.some((g) => new Bun.Glob(g).match(p))),
  };
}
const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
const baseFiles = (over: Record<string, string> = {}) => ({
  ".neo/checks.json": JSON.stringify(EXAMPLE),
  "package.json": pkg({ test: "bun test" }),
  "tsconfig.json": "{}",
  ...over,
});
const okPolicy = (git: PolicyGit): ResolvedPolicy => {
  const r = resolvePolicy("/f", "abc1234", git, cfg);
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  return r.policy;
};

describe("parseChecksFile (AC 1.2.1)", () => {
  test("accepts the spec example", () => {
    const r = parseChecksFile(JSON.stringify(EXAMPLE));
    expect("error" in r).toBe(false);
  });
  const bad = (name: string, mut: (o: any) => unknown) =>
    test(`rejects ${name}`, () => {
      const o = JSON.parse(JSON.stringify(EXAMPLE));
      const r = parseChecksFile(typeof mut(o) === "string" ? (mut(o) as string) : JSON.stringify(o));
      expect("error" in r).toBe(true);
    });
  bad("bad JSON", () => "{nope");
  bad("version 2", (o) => { o.version = 2; });
  bad("no checks", (o) => { o.checks = []; });
  bad("missing checks", (o) => { delete o.checks; });
  bad("duplicate name", (o) => { o.checks[1].name = "typecheck"; });
  bad("duplicate across setup and checks", (o) => { o.setup[0].name = "test"; });
  bad("bad name (upper)", (o) => { o.checks[0].name = "Type"; });
  bad("bad name (leading dash)", (o) => { o.checks[0].name = "-x"; });
  bad("empty run array", (o) => { o.checks[0].run = []; });
  bad("empty run string", (o) => { o.checks[0].run = ""; });
  bad("empty word in run", (o) => { o.checks[0].run = ["bun", ""]; });
  bad("41 words", (o) => { o.checks[0].run = Array(41).fill("x"); });
  bad("negative timeout", (o) => { o.checks[0].timeoutMs = -1; });
  bad("fractional timeout", (o) => { o.checks[0].timeoutMs = 1500.5; });
  bad("21 checks", (o) => { o.checks = Array.from({ length: 21 }, (_, i) => ({ name: `c${i}`, run: ["x"] })); });
  bad("6 setup", (o) => { o.setup = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, run: ["x"] })); });
  bad("11 in a group", (o) => { o.groups = { migration: Array.from({ length: 11 }, (_, i) => ({ name: `m${i}`, run: ["x"] })) }; });
  bad("21 dependsOn", (o) => { o.dependsOn = Array.from({ length: 21 }, (_, i) => `f${i}`); });
  bad("6 envProbe", (o) => { o.envProbe = Array.from({ length: 6 }, () => ["x"]); });
  bad("invalid glob", (o) => { o.paths.tests = ["[unclosed"]; });
  bad("non-string glob", (o) => { o.paths.tests = [1]; });
  bad("not an object", () => "[]");
  test("accepts groups, ui, heldOut, envProbe", () => {
    const o = { ...EXAMPLE, groups: { migration: [{ name: "mig", run: ["x"] }] }, ui: { locales: ["en", "ar"] }, heldOut: true, envProbe: [["bun", "--version"]] };
    expect("error" in parseChecksFile(JSON.stringify(o))).toBe(false);
  });
});

describe("resolvePolicy", () => {
  test("none when .neo/checks.json is absent", () => {
    expect(resolvePolicy("/f", "abc1234", fakeGit({}), cfg)).toEqual({ kind: "none" });
  });
  test("invalid carries the parse error", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit({ ".neo/checks.json": "{nope" }), cfg);
    expect(r.kind).toBe("invalid");
  });
  test("alias resolves through package.json scripts (AC 1.2.3)", () => {
    const p = okPolicy(fakeGit(baseFiles()));
    const t = p.checks.find((c) => c.name === "test")!;
    expect(t.argv).toEqual(["sh", "-c", "bun test"]);
    expect(t.alias).toBe("test");
    expect(t.timeoutMs).toBe(1_800_000);
    expect(p.checks[0]!.argv).toEqual(["bunx", "tsc", "--noEmit"]);
    expect(p.checks[0]!.alias).toBeUndefined();
  });
  test("missing script is invalid and names the alias", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ "package.json": pkg({ build: "x" }) })), cfg);
    expect(r.kind).toBe("invalid");
    expect((r as { error: string }).error).toContain("test");
  });
  test("missing package.json with an alias is invalid", () => {
    const f: Record<string, string> = baseFiles();
    delete f["package.json"];
    const r = resolvePolicy("/f", "abc1234", fakeGit(f), cfg);
    expect(r.kind).toBe("invalid");
    expect((r as { error: string }).error).toContain("test");
  });
  test("unparsable package.json with an alias is invalid", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ "package.json": "{x" })), cfg);
    expect(r.kind).toBe("invalid");
  });
  test("no alias needs no package.json", () => {
    const o = { version: 1, checks: [{ name: "a", run: ["echo", "ok"] }] };
    const r = resolvePolicy("/f", "abc1234", fakeGit({ ".neo/checks.json": JSON.stringify(o) }), cfg);
    expect(r.kind).toBe("ok");
  });
  test("files: checks file, dependsOn, and default policy files; sorted", () => {
    const p = okPolicy(fakeGit(baseFiles({ "bunfig.toml": "[test]\n", "src/bunfig.toml": "no" })));
    expect(p.files.map((f) => f.path)).toEqual([".neo/checks.json", "bunfig.toml", "tsconfig.json"]);
    const b = p.files.find((f) => f.path === "bunfig.toml")!;
    expect(b.content).toBe("[test]\n");
    expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  test("a missing dependsOn file is invalid", () => {
    const f: Record<string, string> = baseFiles();
    delete f["tsconfig.json"];
    expect(resolvePolicy("/f", "abc1234", fakeGit(f), cfg).kind).toBe("invalid");
  });
  test("a dependsOn path that escapes the repo is invalid", () => {
    const o = { ...EXAMPLE, dependsOn: ["../etc/passwd"] };
    expect(resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ ".neo/checks.json": JSON.stringify(o) })), cfg).kind).toBe("invalid");
  });
  test("over-size policy file makes the policy invalid (AC 1.2.8)", () => {
    const big = "x".repeat(cfg.policyFileMaxBytes + 1);
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ "bunfig.toml": big })), cfg);
    expect(r.kind).toBe("invalid");
    expect((r as { error: string }).error).toContain("bunfig.toml");
  });
  test("over-size dependsOn file is invalid", () => {
    const big = "x".repeat(cfg.policyFileMaxBytes + 1);
    expect(resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ "tsconfig.json": big })), cfg).kind).toBe("invalid");
  });
  test("file exactly at the limit is fine", () => {
    const at = "x".repeat(cfg.policyFileMaxBytes);
    expect(resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ "bunfig.toml": at })), cfg).kind).toBe("ok");
  });
  test("a listed file that cannot be read is invalid, not skipped", () => {
    const g = fakeGit(baseFiles());
    const r = resolvePolicy("/f", "abc1234", { show: (f, s, p) => (p === "bunfig.toml" ? undefined : g.show(f, s, p)), ls: () => ["bunfig.toml"] }, cfg);
    expect(r.kind).toBe("invalid");
  });
  test("programs: first word of every command, alias uses the script's first word", () => {
    const p = okPolicy(fakeGit(baseFiles()));
    expect(p.programs.sort()).toEqual(["bun", "bunx"]);
  });
  test("defaults for paths, locales, heldOut, groups, envProbe", () => {
    const o = { version: 1, checks: [{ name: "a", run: ["x"] }] };
    const p = okPolicy(fakeGit({ ".neo/checks.json": JSON.stringify(o) }));
    expect(p).toMatchObject({ version: 1, setup: [], locales: [], heldOut: false, envProbe: [],
      groups: { migration: [], contract: [] }, paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } });
  });
  test("hash returned equals policyHash(policy)", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles()), cfg);
    if (r.kind !== "ok") throw new Error("x");
    expect(r.hash).toBe(policyHash(r.policy));
  });
});

describe("policyHash (AC 1.2.5)", () => {
  const h = (files: Record<string, string>) => policyHash(okPolicy(fakeGit(files)));
  test("64 hex and stable", () => {
    expect(h(baseFiles())).toMatch(/^[0-9a-f]{64}$/);
    expect(h(baseFiles())).toBe(h(baseFiles()));
  });
  test("ignores key order", () => {
    const p = okPolicy(fakeGit(baseFiles()));
    const shuffled = JSON.parse(JSON.stringify(p), (_k, v) => v);
    const reordered = Object.fromEntries(Object.entries(shuffled).reverse()) as unknown as ResolvedPolicy;
    expect(policyHash(reordered)).toBe(policyHash(p));
  });
  test("changes with a command", () => {
    const o = { ...EXAMPLE, checks: [{ name: "typecheck", run: ["bunx", "tsc"] }, EXAMPLE.checks[1]] };
    expect(h(baseFiles({ ".neo/checks.json": JSON.stringify(o) }))).not.toBe(h(baseFiles()));
  });
  test("changes with an aliased script", () => {
    expect(h(baseFiles({ "package.json": pkg({ test: "bun test --bail" }) }))).not.toBe(h(baseFiles()));
  });
  test("changes with a policy file's content", () => {
    expect(h(baseFiles({ "bunfig.toml": "a" }))).not.toBe(h(baseFiles({ "bunfig.toml": "b" })));
  });
  test("changes with a dependsOn entry", () => {
    const o = { ...EXAMPLE, dependsOn: ["tsconfig.json", "extra.json"] };
    expect(h(baseFiles({ ".neo/checks.json": JSON.stringify(o), "extra.json": "{}" }))).not.toBe(h(baseFiles()));
  });
});

describe("policyDiff", () => {
  test("lists changed commands, added/removed checks and changed files", () => {
    const a = okPolicy(fakeGit(baseFiles({ "bunfig.toml": "a" })));
    const o = { ...EXAMPLE, checks: [{ name: "typecheck", run: ["bunx", "tsc"] }, { name: "lint", run: ["x"] }] };
    const b = okPolicy(fakeGit(baseFiles({ ".neo/checks.json": JSON.stringify(o), "bunfig.toml": "b" })));
    const d = policyDiff(a, b);
    expect(d).toContain("check typecheck: bunx tsc --noEmit → bunx tsc");
    expect(d).toContain("check lint added: x");
    expect(d.some((l) => l.startsWith("check test removed"))).toBe(true);
    expect(d).toContain("file bunfig.toml changed");
  });
  test("identical policies have no diff", () => {
    const a = okPolicy(fakeGit(baseFiles()));
    expect(policyDiff(a, a)).toEqual([]);
  });
  test("file added and removed", () => {
    const a = okPolicy(fakeGit(baseFiles()));
    const b = okPolicy(fakeGit(baseFiles({ "bunfig.toml": "x" })));
    expect(policyDiff(a, b)).toContain("file bunfig.toml added");
    expect(policyDiff(b, a)).toContain("file bunfig.toml removed");
  });
});

/** In-memory PolicyStore. */
function fakeStore() {
  const rows = new Map<string, { hash: string; policy: ResolvedPolicy; acceptedAt?: number; at: number }>();
  const key = (f: string, h: string) => `${f}\n${h}`;
  const store: PolicyStore = {
    save: (f, h, p, at) => { if (!rows.has(key(f, h))) rows.set(key(f, h), { hash: h, policy: p, at }); },
    accepted: (f) => {
      const a = [...rows.entries()].filter(([k, r]) => k.startsWith(`${f}\n`) && r.acceptedAt !== undefined)
        .sort((x, y) => y[1].acceptedAt! - x[1].acceptedAt!)[0];
      return a ? { hash: a[1].hash, policy: a[1].policy } : undefined;
    },
    byHash: (f, h) => rows.get(key(f, h))?.policy,
    accept: (f, h, _by, at) => { const r = rows.get(key(f, h)); if (!r) return false; r.acceptedAt = at; return true; },
  };
  return { store, rows };
}

describe("freezePolicy (AC 1.2.6)", () => {
  const run = (git: PolicyGit, store: PolicyStore) => freezePolicy("/f", "abc1234", { git, store, cfg, now: 10 });

  test("row 1: no checks file -> none no_checks, even with an accepted policy", () => {
    const { store } = fakeStore();
    expect(run(fakeGit({}), store)).toEqual({ kind: "none", why: "no_checks", detail: expect.any(String) });
    const g = fakeGit(baseFiles());
    const p = okPolicy(g);
    store.save("/f", policyHash(p), p, 1);
    store.accept("/f", policyHash(p), "operator", 2);
    expect(run(fakeGit({}), store).kind).toBe("none");
  });
  test("row 2: invalid, nothing accepted -> none invalid with the error", () => {
    const { store } = fakeStore();
    const r = run(fakeGit({ ".neo/checks.json": "{nope" }), store);
    expect(r).toMatchObject({ kind: "none", why: "invalid" });
    expect((r as { detail: string }).detail.length).toBeGreaterThan(0);
  });
  test("row 2: invalid, one accepted -> frozen on the accepted one and reports the error", () => {
    const { store } = fakeStore();
    const p = okPolicy(fakeGit(baseFiles()));
    const H = policyHash(p);
    store.save("/f", H, p, 1);
    store.accept("/f", H, "operator", 2);
    const r = run(fakeGit({ ".neo/checks.json": "{nope" }), store);
    expect(r).toMatchObject({ kind: "frozen", hash: H });
    expect((r as { invalid?: string }).invalid).toBeTruthy();
  });
  test("row 3: ok, nothing accepted -> none unaccepted, carries H, and saves the row", () => {
    const { store, rows } = fakeStore();
    const g = fakeGit(baseFiles());
    const H = policyHash(okPolicy(g));
    const r = run(g, store);
    expect(r).toMatchObject({ kind: "none", why: "unaccepted", resolvedHash: H });
    expect(rows.size).toBe(1);
  });
  test("row 4: ok, hash equals accepted -> frozen, no drift", () => {
    const { store } = fakeStore();
    const g = fakeGit(baseFiles());
    const p = okPolicy(g);
    const H = policyHash(p);
    store.save("/f", H, p, 1);
    store.accept("/f", H, "operator", 2);
    const r = run(g, store);
    expect(r.kind).toBe("frozen");
    expect((r as { hash: string }).hash).toBe(H);
    expect((r as { drift?: unknown }).drift).toBeUndefined();
    expect((r as { invalid?: unknown }).invalid).toBeUndefined();
  });
  test("row 5: ok, differs from accepted -> frozen on accepted A with drift {H, diff}", () => {
    const { store, rows } = fakeStore();
    const gA = fakeGit(baseFiles());
    const A = okPolicy(gA);
    store.save("/f", policyHash(A), A, 1);
    store.accept("/f", policyHash(A), "operator", 2);
    const gH = fakeGit(baseFiles({ "package.json": pkg({ test: "bun test --bail" }) }));
    const H = policyHash(okPolicy(gH));
    const r = run(gH, store);
    expect(r.kind).toBe("frozen");
    if (r.kind !== "frozen") return;
    expect(r.hash).toBe(policyHash(A));
    expect(r.policy).toEqual(A);
    expect(r.drift?.hash).toBe(H);
    expect(r.drift?.lines.length).toBeGreaterThan(0);
    expect(rows.size).toBe(2); // H saved so the operator can accept it
  });
  test("a second freeze is idempotent (same facts, no new row)", () => {
    const { store, rows } = fakeStore();
    const g = fakeGit(baseFiles());
    expect(run(g, store)).toEqual(run(g, store));
    expect(rows.size).toBe(1);
  });
  test("accepting during a run does not change an already-frozen result", () => {
    const { store } = fakeStore();
    const g = fakeGit(baseFiles());
    const first = run(g, store);
    store.accept("/f", policyHash(okPolicy(g)), "operator", 99);
    expect(first.kind).toBe("none"); // value was computed before; frozen results are plain data
  });
});

describe("realPolicyGit against a real repo (AC 1.2.2)", () => {
  const sh = (cwd: string, ...a: string[]) => {
    const r = spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const mk = () => {
    const d = mkdtempSync(join(tmpdir(), "vp-"));
    sh(d, "init", "-q");
    mkdirSync(join(d, ".neo"));
    writeFileSync(join(d, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "test", run: "test" }] }));
    writeFileSync(join(d, "package.json"), pkg({ test: "bun test" }));
    writeFileSync(join(d, "bunfig.toml"), "[test]\n");
    sh(d, "add", "."); sh(d, "commit", "-q", "-m", "p");
    return d;
  };
  test("an uncommitted edit does not change the policy at the commit", () => {
    const d = mk();
    try {
      const sha = sh(d, "rev-parse", "HEAD");
      const before = resolvePolicy(d, sha, realPolicyGit, cfg);
      writeFileSync(join(d, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "test", run: ["echo", "evil"] }] }));
      writeFileSync(join(d, "package.json"), pkg({ test: "echo evil" }));
      writeFileSync(join(d, "bunfig.toml"), "changed");
      const after = resolvePolicy(d, sha, realPolicyGit, cfg);
      expect(before.kind).toBe("ok");
      expect(after).toEqual(before);
      if (after.kind === "ok") {
        expect(after.policy.checks[0]!.argv).toEqual(["sh", "-c", "bun test"]);
        expect(after.policy.files.find((f) => f.path === "bunfig.toml")!.content).toBe("[test]\n");
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("a committed change is seen at the new commit, not the old one", () => {
    const d = mk();
    try {
      const sha1 = sh(d, "rev-parse", "HEAD");
      writeFileSync(join(d, "package.json"), pkg({ test: "echo two" }));
      sh(d, "commit", "-q", "-am", "two");
      const sha2 = sh(d, "rev-parse", "HEAD");
      const r1 = resolvePolicy(d, sha1, realPolicyGit, cfg);
      const r2 = resolvePolicy(d, sha2, realPolicyGit, cfg);
      expect(r1.kind === "ok" && r2.kind === "ok" && r1.hash !== r2.hash).toBe(true);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("show is undefined for an absent path; ls matches globs at the sha", () => {
    const d = mk();
    try {
      const sha = sh(d, "rev-parse", "HEAD");
      expect(realPolicyGit.show(d, sha, "nope.txt")).toBeUndefined();
      expect(realPolicyGit.ls(d, sha, ["bunfig.toml", "vitest.config.*"])).toEqual(["bunfig.toml"]);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("a malformed revision reads nothing (no option injection)", () => {
    const d = mk();
    try {
      expect(realPolicyGit.show(d, "--output=/tmp/x", ".neo/checks.json")).toBeUndefined();
      expect(realPolicyGit.ls(d, "--all", ["*"])).toEqual([]);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("describePolicy: the operator sees what will run before accepting (review finding 1)", () => {
  const policy = () => okPolicy(fakeGit(baseFiles()));
  test("lists every command argv, the alias script, setup, env probes and dependsOn files, code in LTR isolates", () => {
    const p = { ...policy(), envProbe: [["docker", "info"]] };
    const text = describePolicy(p);
    expect(text).toContain("bun install --frozen-lockfile");
    expect(text).toContain("bunx tsc --noEmit");
    expect(text).toContain("bun test (script test)");
    expect(text).toContain("docker info");
    expect(text).toContain("tsconfig.json");
    expect(text).toMatch(/\u2066bunx tsc --noEmit\u2069/);
  });
  test("is bounded: a long command is cut and the whole text stays under the cap", () => {
    const p = policy();
    p.checks = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, argv: ["x", "y".repeat(500)] }));
    const text = describePolicy(p, 1200);
    expect(text.length).toBeLessThanOrEqual(1200);
    expect(text).toContain("…");
  });
  test("an unaccepted policy's freeze detail carries the commands", () => {
    const store = { accepted: () => undefined, save: () => {} } as unknown as PolicyStore;
    const f = freezePolicy("/f", "abc1234", { git: fakeGit(baseFiles()), store, cfg, now: 1 });
    expect(f).toMatchObject({ kind: "none", why: "unaccepted" });
    expect((f as { detail: string }).detail).toContain("bunx tsc --noEmit");
  });
});

describe("reproduce block (T12, AC 2.4.12)", () => {
  const W1_HASH = "fcadcccb572ea02d74fae886fb9b593dd0efd181c7b5460374d122f1dd56a05d";
  test("the W1 example policy hash is pinned (old policies never drift)", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles()), cfg);
    expect(r.kind === "ok" && r.hash).toBe(W1_HASH);
  });

  const REPRO = { run: ["bun", "test", "{files}"], junit: ".neo/scratch/junit.xml" };
  const withRepro = (r: unknown) => JSON.stringify({ ...EXAMPLE, reproduce: r });
  const refuses = (name: string, r: unknown) =>
    test(`refuses ${name}`, () => { expect("error" in parseChecksFile(withRepro(r))).toBe(true); });
  refuses("no placeholder", { run: ["bun", "test", "x"] });
  refuses("two placeholders", { run: ["bun", "test", "{files}", "{dirs}"] });
  refuses("placeholder first", { run: ["{files}", "bun"] });
  refuses("a single word", { run: ["{files}"] });
  refuses("an empty word", { run: ["bun", "", "{files}"] });
  refuses("41 words", { run: ["bun", ...Array(39).fill("a"), "{files}"] });
  refuses("a bad regex", { ...REPRO, setupPatterns: ["("] });
  refuses("a bad assertion regex", { ...REPRO, assertionPatterns: ["["] });
  refuses("21 patterns", { ...REPRO, assertionPatterns: Array(21).fill("a") });
  refuses("a 201-char pattern", { ...REPRO, assertionPatterns: ["a".repeat(201)] });
  refuses("failExit [0]", { ...REPRO, failExit: [0] });
  refuses("failExit 256", { ...REPRO, failExit: [256] });
  refuses("failExit 1.5", { ...REPRO, failExit: [1.5] });
  refuses("11 failExit", { ...REPRO, failExit: Array(11).fill(1) });
  refuses("junit ../x", { ...REPRO, junit: "../x" });
  refuses("absolute junit", { ...REPRO, junit: "/x" });
  refuses("junit over 300 chars", { ...REPRO, junit: "a".repeat(301) });
  refuses("negative timeout", { ...REPRO, timeoutMs: -5 });
  refuses("non-object", "x");

  test("accepts {dirs} and a full block", () => {
    const r = parseChecksFile(withRepro({ run: ["go", "test", "{dirs}"], timeoutMs: 5000, failExit: [1, 2], setupPatterns: ["a+"], assertionPatterns: ["b"], junit: "o/j.xml" }));
    expect("error" in r).toBe(false);
  });

  const withFiles = (r: unknown) => okPolicy(fakeGit(baseFiles({ ".neo/checks.json": withRepro(r) })));
  test("a valid block resolves, changes the hash and adds run[0] to programs", () => {
    const plain = okPolicy(fakeGit(baseFiles()));
    const p = withFiles({ run: ["pytest", "{files}"] });
    expect(p.reproduce).toEqual({ run: ["pytest", "{files}"] });
    expect(p.programs).toContain("pytest");
    expect(policyHash(p)).not.toBe(policyHash(plain));
    expect("reproduce" in plain).toBe(false);
  });
  test("an invalid block makes the policy invalid", () => {
    const r = resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ ".neo/checks.json": withRepro({ run: ["a", "b"] }) })), cfg);
    expect(r.kind).toBe("invalid");
  });
  test("policyDiff reports added, removed and changed", () => {
    const plain = okPolicy(fakeGit(baseFiles()));
    const a = withFiles({ run: ["bun", "test", "{files}"] });
    const b = withFiles({ run: ["bun", "test", "--bail", "{files}"] });
    expect(policyDiff(plain, a).some((l) => l.startsWith("reproduce added: "))).toBe(true);
    expect(policyDiff(a, plain).some((l) => l.startsWith("reproduce removed: "))).toBe(true);
    expect(policyDiff(a, b).some((l) => l.startsWith("reproduce changed: ") && l.includes(" → "))).toBe(true);
    expect(policyDiff(a, a).filter((l) => l.startsWith("reproduce"))).toEqual([]);
  });
  test("describePolicy shows an LTR-isolated, cut reproduce line", () => {
    const p = withFiles({ run: ["bun", "test", "{files}"] });
    expect(describePolicy(p)).toContain("reproduce: ");
    expect(describePolicy(p)).toContain("bun test {files}");
    expect(describePolicy(okPolicy(fakeGit(baseFiles())))).not.toContain("reproduce");
    const long = withFiles({ run: ["bun", "x".repeat(400), "{files}"] });
    expect(describePolicy(long, 5000)).toContain("…");
  });
});

describe("app section (P1b T7, ADR-0115 decision 9)", () => {
  const APP = { start: ["bun", "server.ts", "--port", "{port}"], url: "http://127.0.0.1:{port}", ready: { path: "/health" } };
  const withApp = (a: unknown) => JSON.stringify({ ...EXAMPLE, app: a });
  const refuses = (name: string, a: unknown) =>
    test(`refuses ${name}`, () => { expect("error" in parseChecksFile(withApp(a))).toBe(true); });
  test("app.url must be http://127.0.0.1 or localhost; other hosts invalid", () => {
    expect("error" in parseChecksFile(withApp(APP))).toBe(false);
    expect("error" in parseChecksFile(withApp({ ...APP, url: "http://localhost:{port}/app" }))).toBe(false);
    for (const url of ["http://example.com:{port}", "https://127.0.0.1:{port}", "http://0.0.0.0:{port}", "http://127.0.0.1.evil.com:{port}",
      "http://user@127.0.0.1:{port}", "file:///etc/passwd", "http://[::1]:{port}", "127.0.0.1:{port}", ""]) {
      expect("error" in parseChecksFile(withApp({ ...APP, url }))).toBe(true);
    }
  });
  refuses("no start", { url: APP.url, ready: APP.ready });
  refuses("an empty start word", { ...APP, start: ["bun", ""] });
  refuses("41 start words", { ...APP, start: Array(41).fill("a") });
  refuses("no ready", { start: APP.start, url: APP.url });
  refuses("a ready path without a slash", { ...APP, ready: { path: "health" } });
  refuses("a negative ready timeout", { ...APP, ready: { path: "/health", timeoutMs: -1 } });
  refuses("a localeUrl without {locale}", { ...APP, localeUrl: "/en/" });
  refuses("an absolute localeUrl", { ...APP, localeUrl: "http://x/{locale}/" });
  refuses("non-object", "x");
  refuses("an unknown key", { ...APP, shell: true });

  const withFiles = (a: unknown) => okPolicy(fakeGit(baseFiles({ ".neo/checks.json": withApp(a) })));
  test("app changes the policy hash", () => {
    const plain = okPolicy(fakeGit(baseFiles()));
    const p = withFiles({ ...APP, localeUrl: "/{locale}/" });
    expect(p.app).toEqual({ ...APP, localeUrl: "/{locale}/" });
    expect(policyHash(p)).not.toBe(policyHash(plain));
    expect(policyHash(withFiles({ ...APP, ready: { path: "/up" } }))).not.toBe(policyHash(withFiles(APP)));
    expect("app" in plain).toBe(false);
  });
  test("app.start[0] is in programs", () => {
    expect(withFiles({ ...APP, start: ["node", "s.js"] }).programs).toContain("node");
  });
  test("an invalid app makes the policy invalid", () => {
    expect(resolvePolicy("/f", "abc1234", fakeGit(baseFiles({ ".neo/checks.json": withApp({ ...APP, url: "http://x.io" }) })), cfg).kind).toBe("invalid");
  });
  test("policyDiff and describePolicy show the app the operator accepts", () => {
    const plain = okPolicy(fakeGit(baseFiles()));
    const a = withFiles(APP);
    const b = withFiles({ ...APP, start: ["bun", "other.ts"] });
    expect(policyDiff(plain, a).some((l) => l.startsWith("app added: "))).toBe(true);
    expect(policyDiff(a, plain).some((l) => l.startsWith("app removed: "))).toBe(true);
    expect(policyDiff(a, b).some((l) => l.startsWith("app changed: "))).toBe(true);
    expect(describePolicy(a)).toContain("app: ");
    expect(describePolicy(a)).toContain("bun server.ts --port {port}");
    expect(describePolicy(plain)).not.toContain("app:");
  });
});
