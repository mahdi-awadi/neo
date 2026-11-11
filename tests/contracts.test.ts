import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry } from "../src/engine/catalog";
import {
  buildContractCtx, contractBaseline, contractExitResult, contractFilePath, fillArgv, placeholderProblem, writeContractFile,
  type ContractCtxDeps, type ContractMode,
} from "../src/engine/contracts";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const ok = { env: "dev" as const, api: "shop-api", sha: SHA, base: ".neo/contracts/shop-api/dev-base.yaml", head: "api/openapi.yaml", contract: ".neo/contracts/shop-api/dev-contract.yaml" };

describe("fillArgv (6.4.2, SEC.5)", () => {
  test("fills whole words and parts of words", () => {
    expect(fillArgv(["x", "{base}", "{head}", "--to-environment={env}", "{api}@{sha}"], ok)).toEqual([
      "x", ok.base, ok.head, "--to-environment=dev", `shop-api@${SHA}`,
    ]);
  });
  test.each([
    ["env", { env: "qa" }], ["api", { api: "Bad;rm" }], ["sha", { sha: "abc" }], ["sha upper", { sha: "A".repeat(40) }],
    ["base", { base: "/etc/passwd" }], ["base traversal", { base: ".neo/contracts/../x/dev-base.yaml" }],
    ["head dash", { head: "-rf" }], ["head ..", { head: "a/../b" }], ["head shell", { head: "a;b" }], ["contract", { contract: "x" }],
  ])("a bad %s makes it unavailable", (_n, over) => {
    const v = { ...ok, ...over } as typeof ok;
    expect(fillArgv(["{env}", "{api}", "{sha}", "{base}", "{head}", "{contract}"], v)).toHaveProperty("unavailable");
  });
  test("a placeholder with no value, or an unknown one, is unavailable", () => {
    expect(fillArgv(["{base}"], { env: "dev", api: "a1", sha: SHA })).toHaveProperty("unavailable");
    expect(fillArgv(["{nope}"], ok)).toHaveProperty("unavailable");
  });
  test("a value is never re-scanned and never shell-expanded", () => {
    expect(fillArgv(["{head}"], { ...ok, head: "a$&b.yaml" })).toHaveProperty("unavailable"); // $ is not in the path pattern
    expect(fillArgv(["{api}{env}"], { ...ok, api: "a1" })).toEqual(["a1dev"]);
    expect(fillArgv(["$(id)", "`x`"], ok)).toEqual(["$(id)", "`x`"]); // words pass as data, not as shell
  });
  test("words without placeholders pass unchanged", () => {
    expect(fillArgv(["docker", "-v", ".:/w:ro"], ok)).toEqual(["docker", "-v", ".:/w:ro"]);
  });
});

describe("placeholderProblem", () => {
  test("rules of spec 7.1", () => {
    expect(placeholderProblem({ run: ["{base}", "{head}", "{env}"], side: "provider" })).toBeUndefined();
    expect(placeholderProblem({ run: ["{contract}"], side: "provider" })).toContain("{contract}");
    expect(placeholderProblem({ run: ["{head}"], side: "consumer" })).toContain("{head}");
    expect(placeholderProblem({ run: ["{zzz}"], side: "consumer" })).toContain("unknown");
    expect(placeholderProblem({ run: ["{sha}"] })).toContain("side");
    expect(placeholderProblem({ run: "script" , side: "consumer" })).toBeUndefined();
  });
});

describe("exit codes only (SEC.5, 6.4.3)", () => {
  const ex = [125, 126, 127];
  test("mapping", () => {
    expect(contractExitResult({ exit: 0 }, ex)).toEqual({ result: "pass" });
    expect(contractExitResult({ exit: 1 }, ex).result).toBe("fail");
    expect(contractExitResult({ exit: 2 }, ex).result).toBe("fail");
    for (const e of ex) expect(contractExitResult({ exit: e }, ex).result).toBe("unavailable");
    expect(contractExitResult({ exit: null, spawnError: true }, ex).result).toBe("unavailable");
    expect(contractExitResult({ exit: 0, timedOut: true }, ex).result).toBe("timeout");
    expect(contractExitResult({ exit: null }, ex).result).toBe("fail");
  });
});

describe("contract files", () => {
  test("path from the catalogue extension; bad input is unavailable", () => {
    expect(contractFilePath("shop-api", "prod", "base", "api/openapi.YAML")).toBe(".neo/contracts/shop-api/prod-base.yaml");
    expect(contractFilePath("Bad", "prod", "base", "a.json")).toHaveProperty("unavailable");
    expect(contractFilePath("a1", "qa" as never, "base", "a.json")).toHaveProperty("unavailable");
  });
  test("writeContractFile writes inside the checkout and refuses other paths", () => {
    const d = mkdtempSync(join(tmpdir(), "ct-"));
    try {
      writeContractFile(d, ".neo/contracts/a1/dev-base.json", "{}");
      expect(readFileSync(join(d, ".neo/contracts/a1/dev-base.json"), "utf8")).toBe("{}");
      expect(() => writeContractFile(d, "../evil", "x")).toThrow();
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

const entry = (over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  v: 1, name: "shop", type: "service", lifecycle: "production",
  provides: [{ name: "shop-api", type: "openapi", lifecycle: "production", contract: "api/openapi.yaml" }],
  consumes: ["auth-api"], dependsOn: [], ...over,
});
function deps(over: Partial<ContractCtxDeps> = {}): ContractCtxDeps {
  const files: Record<string, string> = { [`/shop@${SHA}:api/openapi.yaml`]: "base", [`/auth@${SHA2}:spec.json`]: "{}" };
  const show = (f: string, s: string, p: string) => files[`${f}@${s}:${p}`];
  const providerOf = (api: string) => (api === "auth-api" ? { project: "auth", folder: "/auth", type: "openapi" as const, path: "spec.json" } : api === "shop-api" ? { project: "shop", folder: "/shop", type: "openapi" as const, path: "api/openapi.yaml" } : undefined);
  const liveSha = async (p: string) => (p === "auth" ? SHA2 : p === "shop" ? SHA : undefined);
  return { entry: (p) => (p === "shop" ? entry() : undefined), providerOf, show, liveSha, maxFileBytes: 100, baseline: { liveSha, show, maxFileBytes: 100, providerOf, sanctioned: async () => undefined }, ...over };
}
const base = { project: "shop", folder: "/shop", sha: SHA2, baseSha: SHA };

describe("private asynchronous contract readers", () => {
  const live = "c".repeat(40);
  const sanctioned = "d".repeat(40);
  const modes: ContractMode[] = ["order", "leg", "revision", "cell"];
  const textAt = (folder: string, sha: string, path: string) => `${folder}@${sha}:${path}`;
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");

  test.each(modes)("%s awaits private reads and preserves selected provider/consumer bytes and hashes", async (mode) => {
    const d = deps();
    const reads: string[] = [];
    d.maxFileBytes = d.baseline.maxFileBytes = 200;
    d.liveSha = d.baseline.liveSha = async (project, env) => project === "auth" ? SHA2 : env === "prod" ? live : SHA;
    d.show = d.baseline.show = async (folder, sha, path) => {
      await Bun.sleep(1);
      const text = textAt(folder, sha, path);
      reads.push(text);
      return text;
    };
    d.baseline.sanctioned = async (i) => {
      expect(i).toMatchObject({ provider: "shop", api: "shop-api", rangeHead: SHA2 });
      expect(i.liveSha).toBe(i.env === "prod" ? live : SHA);
      return i.env === "prod" ? sanctioned : undefined;
    };
    const c = await buildContractCtx({ ...base, mode, envs: ["dev", "prod", "dev"], leg: { changesetId: 1, role: "provider" } }, d);
    expect(c.envs).toEqual(["dev", "prod"]);
    const expectedReads: string[] = [];
    if (mode === "cell") expect(c.provides).toEqual([]);
    else for (const env of c.envs) {
      const sha = mode === "order" || env === "dev" ? SHA : mode === "revision" ? sanctioned : live;
      const text = textAt("/shop", sha, "api/openapi.yaml");
      expectedReads.push(text);
      expect(c.provides[0]!.base[env]).toEqual({ api: "shop-api", type: "openapi", project: "shop", sha, path: "api/openapi.yaml", text, hash: hash(text) });
    }
    for (const env of c.envs) {
      const text = textAt("/auth", SHA2, "spec.json");
      expectedReads.push(text);
      expect(c.consumes[0]!.contract[env]).toEqual({ api: "auth-api", type: "openapi", project: "auth", sha: SHA2, path: "spec.json", text, hash: hash(text) });
    }
    expect(reads).toEqual(expectedReads);
  });

  test.each([undefined, "ééé", "éé"])("delayed missing and bounded UTF-8 bytes: %s", async (text) => {
    const d = deps();
    d.maxFileBytes = d.baseline.maxFileBytes = 4;
    d.show = d.baseline.show = async () => { await Bun.sleep(1); return text; };
    const expected = (path: string, sha: string) => text === undefined
      ? { unavailable: `contract file ${path} does not exist at ${sha.slice(0, 12)}` }
      : text === "ééé" ? { unavailable: `contract file ${path} is over 4 bytes` } : { text, hash: hash(text) };
    const c = await buildContractCtx({ ...base, mode: "order", envs: [] }, d);
    expect(c.provides[0]!.base.dev).toMatchObject(expected("api/openapi.yaml", SHA));
    expect(c.consumes[0]!.contract.dev).toMatchObject(expected("spec.json", SHA2));
    expect(await contractBaseline({ provider: "shop", folder: "/shop", api: "shop-api", env: "dev", rangeHead: SHA2 }, d.baseline)).toMatchObject(expected("api/openapi.yaml", SHA));
  });

  test.each(modes)("%s propagates rejected private reads", async (mode) => {
    const error = new Error("private read revoked");
    const d = deps();
    d.show = d.baseline.show = async () => { await Bun.sleep(1); throw error; };
    await expect(buildContractCtx({ ...base, mode, envs: [] }, d)).rejects.toBe(error);
  });

  test("invalid commit selections never reach the asynchronous reader", async () => {
    const d = deps({ entry: () => entry({ consumes: [] }) });
    const reads: string[] = [];
    d.show = d.baseline.show = async (_folder, sha) => { reads.push(sha); await Bun.sleep(1); return "unexpected"; };
    d.liveSha = d.baseline.liveSha = async () => "invalid";
    const order = await buildContractCtx({ ...base, baseSha: "invalid", mode: "order", envs: [] }, d);
    expect(order.provides[0]!.base.dev).toEqual({ unavailable: "the base commit of the order is unknown" });
    const leg = await buildContractCtx({ ...base, mode: "leg", envs: [] }, d);
    expect(leg.provides[0]!.base.dev).toEqual({ unavailable: "the live version of shop in dev is unknown" });
    const revision = await buildContractCtx({ ...base, mode: "revision", envs: [] }, d);
    expect(revision.provides[0]!.base.dev).toEqual({ unavailable: "the live version of shop in dev is unknown" });
    d.baseline.liveSha = async () => SHA;
    d.baseline.sanctioned = async () => "invalid";
    const invalidSanctioned = await buildContractCtx({ ...base, mode: "revision", envs: [] }, d);
    expect(invalidSanctioned.provides[0]!.base.dev).toEqual({ unavailable: "the commit of the allowed contract leg for shop-api is not valid" });
    expect(reads).toEqual([]);
  });

  test("canonical synchronous readers preserve bytes/hash and propagate throws", async () => {
    const c = await buildContractCtx({ ...base, mode: "order", envs: [] }, deps());
    expect(c.provides[0]!.base.dev).toMatchObject({ text: "base", hash: hash("base") });
    expect(c.consumes[0]!.contract.dev).toMatchObject({ text: "{}", hash: hash("{}") });
    const error = new Error("canonical read failed");
    await expect(buildContractCtx({ ...base, mode: "order", envs: [] }, deps({ show: () => { throw error; } }))).rejects.toBe(error);
  });
});

describe("buildContractCtx (6.4.4, 6.4.5)", () => {
  test("order: base at the base commit, consumed contract live; envs default to dev", async () => {
    const c = await buildContractCtx({ ...base, mode: "order", envs: [] }, deps());
    expect(c.envs).toEqual(["dev"]);
    expect(c.provides[0]!.base.dev).toMatchObject({ text: "base", sha: SHA, api: "shop-api" });
    expect(c.consumes[0]!.contract.dev).toMatchObject({ text: "{}", project: "auth", sha: SHA2 });
  });
  test("no accepted entry: unavailable with the reason", async () => {
    const c = await buildContractCtx({ ...base, project: "other", mode: "order", envs: ["dev"] }, deps());
    expect(c.unavailable).toContain("no accepted catalogue entry");
  });
  test("missing data is unavailable with its reason", async () => {
    const d = deps({ providerOf: (a) => (a === "auth-api" ? undefined : { project: "shop", folder: "/shop", type: "openapi", path: "gone.yaml" }) });
    const c = await buildContractCtx({ ...base, mode: "order", envs: ["dev"] }, d);
    expect((c.consumes[0]!.contract.dev as { unavailable: string }).unavailable).toContain("no provider");
    const c2 = await buildContractCtx({ ...base, mode: "order", envs: ["dev"], baseSha: undefined }, deps());
    expect((c2.provides[0]!.base.dev as { unavailable: string }).unavailable).toContain("base commit");
    const c3 = await buildContractCtx({ ...base, mode: "order", envs: ["dev"] }, deps({ show: () => "x".repeat(101) }));
    expect((c3.provides[0]!.base.dev as { unavailable: string }).unavailable).toContain("over 100 bytes");
    const c4 = await buildContractCtx({ ...base, mode: "order", envs: ["dev"] }, deps({ show: () => undefined }));
    expect((c4.provides[0]!.base.dev as { unavailable: string }).unavailable).toContain("does not exist");
    const c5 = await buildContractCtx({ ...base, mode: "leg", envs: ["prod"] }, deps({ liveSha: async () => undefined }));
    expect((c5.consumes[0]!.contract.prod as { unavailable: string }).unavailable).toContain("unknown");
  });
  test("leg: live contract per environment; a contract leg skips provider-side checks", async () => {
    const c = await buildContractCtx({ ...base, mode: "leg", envs: ["dev", "prod"], leg: { changesetId: 1, role: "contract" } }, deps());
    expect(Object.keys(c.provides[0]!.base)).toEqual(["dev", "prod"]);
    expect(c.skipProvider).toContain("removes the old contract");
    const c2 = await buildContractCtx({ ...base, mode: "leg", envs: ["dev"], leg: { changesetId: 1, role: "provider" } }, deps());
    expect(c2.skipProvider).toBeUndefined();
  });
  test("cell: no provider side", async () => {
    const c = await buildContractCtx({ ...base, mode: "cell", envs: ["prod"] }, deps());
    expect(c.provides).toEqual([]);
    expect(c.consumes).toHaveLength(1);
  });
  test("revision: the baseline honours a sanctioned contract leg", async () => {
    const d = deps();
    d.baseline.sanctioned = async () => SHA2;
    d.show = d.baseline.show = (f, s, p) => (s === SHA2 ? "removed" : s === SHA ? "live" : undefined);
    const c = await buildContractCtx({ ...base, mode: "revision", envs: ["dev"] }, d);
    expect(c.provides[0]!.base.dev).toMatchObject({ sha: SHA2, text: "removed" });
  });
});

describe("contractBaseline (7.4)", () => {
  const i = { provider: "shop", folder: "/shop", api: "shop-api", env: "prod" as const, rangeHead: SHA2 };
  test("live contract when nothing was sanctioned; unknown live is unavailable", async () => {
    const d = deps().baseline;
    expect(await contractBaseline(i, d)).toMatchObject({ sha: SHA, text: "base" });
    expect(await contractBaseline(i, { ...d, liveSha: async () => undefined })).toHaveProperty("unavailable");
  });
  test("an invalid sanctioned commit fails closed", async () => {
    const d = deps().baseline;
    expect(await contractBaseline(i, { ...d, sanctioned: async () => "zz" })).toHaveProperty("unavailable");
  });
  test("no provider is unavailable", async () => {
    expect(await contractBaseline({ ...i, api: "nope-api" }, deps().baseline)).toHaveProperty("unavailable");
  });
  test("writeContractFile refuses a directory symlink and a leaf symlink, and writes nothing outside", () => {
    const d = mkdtempSync(join(tmpdir(), "ct-"));
    const out = mkdtempSync(join(tmpdir(), "ct-out-"));
    try {
      mkdirSync(join(d, ".neo"), { recursive: true });
      symlinkSync(out, join(d, ".neo/contracts"));
      expect(() => writeContractFile(d, ".neo/contracts/a1/dev-base.json", "x")).toThrow();
      expect(readdirSync(out)).toEqual([]);
      rmSync(join(d, ".neo/contracts"));
      mkdirSync(join(d, ".neo/contracts/a1"), { recursive: true });
      const target = join(out, "victim.json");
      writeFileSync(target, "keep");
      symlinkSync(target, join(d, ".neo/contracts/a1/dev-base.json"));
      expect(() => writeContractFile(d, ".neo/contracts/a1/dev-base.json", "x")).toThrow();
      expect(readFileSync(target, "utf8")).toBe("keep");
    } finally { rmSync(d, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
  });
});
