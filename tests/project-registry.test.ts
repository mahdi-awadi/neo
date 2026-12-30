import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { RawEnvironment, RawHost, RegistryCfg } from "../src/engine/deploy-cfg";
import { createProjectRegistry, normalizeHostName } from "../src/engine/project-registry";

const isSecretPath = (p: string): boolean => basename(dirname(p)) === ".ssh" || p.endsWith(".key");
const KEY = "/root/.ssh/neo-deploy-prod-1";
const HK = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc";

const remote = (env: string, over: Partial<RawHost> = {}, ssh: Record<string, unknown> = {}): RawHost => ({
  env, local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: KEY, hostKey: HK, ...ssh }, ...over,
});
const local = (env = "dev"): RawHost => ({
  env, local: true, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
});
const environment = (host: string, over: Partial<RawEnvironment> = {}): RawEnvironment => ({
  host, owner: "external", domains: [], deployedVersionPath: "version", imageTag: "{sha}", identity: "label",
  prodConfigGlobs: [], ...over,
});
const make = (cfg: RegistryCfg, workRoot = "/work") => createProjectRegistry(cfg, { workRoot, isSecretPath });
const cfgOf = (hosts: Record<string, RawHost>, envs: Record<string, RawEnvironment>, project = "shop"): RegistryCfg =>
  ({ hosts, projects: { [project]: { environments: envs } } });

describe("host rules (AC F.4, registry half)", () => {
  test("a good remote host and a local dev host are kept, with no problems", () => {
    const r = make({ hosts: { "prod-1": remote("prod"), here: local() }, projects: {} });
    expect(r.problems()).toEqual([]);
    expect(r.hosts().map((h) => h.name)).toEqual(["prod-1", "here"]);
    expect(r.host("prod-1")?.ssh?.key).toBe(KEY);
  });
  test("an ssh user that is not a plain account name is dropped (no ssh option smuggling)", () => {
    for (const user of ["-oProxyCommand=x", "a b", "a;b", "", "root\n"]) {
      const r = make({ hosts: { a: remote("prod", {}, { user }) }, projects: {} });
      expect(r.host("a")).toBeUndefined();
      expect(r.problems()).toHaveLength(1);
    }
  });
  test("a key in a .ssh subfolder is dropped with one line", () => {
    const r = make({ hosts: { a: remote("prod", {}, { key: "/root/.ssh/sub/k" }) }, projects: {} });
    expect(r.hosts()).toEqual([]);
    expect(r.problems()).toHaveLength(1);
  });
  test("a key named deploy.txt outside .ssh is dropped", () => {
    const r = make({ hosts: { a: remote("prod", {}, { key: "/srv/deploy.txt" }) }, projects: {} });
    expect(r.host("a")).toBeUndefined();
    expect(r.problems()).toHaveLength(1);
  });
  test("a relative key and a missing ssh block are dropped", () => {
    const r = make({ hosts: { a: remote("prod", {}, { key: "k.key" }), b: { ...remote("prod"), ssh: undefined } }, projects: {} });
    expect(r.hosts()).toEqual([]);
    expect(r.problems()).toHaveLength(2);
  });
  test("a bad host key is dropped", () => {
    const r = make({
      hosts: {
        a: remote("prod", {}, { hostKey: "ssh-dss AAAA" }), b: remote("prod", {}, { hostKey: "ssh-ed25519" }),
        c: remote("prod", {}, { hostKey: "ssh-ed25519 not base64!" }), ok: remote("prod", {}, { hostKey: "ecdsa-sha2-nistp256 AAAA==" }),
      },
      projects: {},
    });
    expect(r.hosts().map((h) => h.name)).toEqual(["ok"]);
    expect(r.problems()).toHaveLength(3);
  });
  test("a host without a valid env is dropped", () => {
    const r = make({ hosts: { a: remote("qa"), b: { ...remote("prod"), env: undefined } }, projects: {} });
    expect(r.hosts()).toEqual([]);
    expect(r.problems()).toHaveLength(2);
  });
  test("two local hosts: the second is dropped", () => {
    const r = make({ hosts: { one: local(), two: local("staging") }, projects: {} });
    expect(r.hosts().map((h) => h.name)).toEqual(["one"]);
    expect(r.problems()).toHaveLength(1);
  });
  test("a local prod host is dropped", () => {
    const r = make({ hosts: { here: local("prod") }, projects: {} });
    expect(r.hosts()).toEqual([]);
    expect(r.localEnv()).toBe("dev");
    expect(r.problems()).toHaveLength(1);
  });
});

describe("environment rules", () => {
  const hosts = { p: remote("prod"), s: remote("staging", {}, { address: "203.0.113.11" }), here: local() };
  test("a prod environment on a staging host is dropped; a staging one on a prod host is kept", () => {
    const r = make(cfgOf(hosts, { prod: environment("s"), staging: environment("p") }));
    expect(r.target("shop", "prod")).toBeUndefined();
    expect(r.target("shop", "staging")?.host).toBe("p");
    expect(r.problems()).toHaveLength(1);
  });
  test("a prod environment on the local host is dropped", () => {
    const r = make(cfgOf(hosts, { prod: environment("here") }));
    expect(r.targets("shop")).toEqual([]);
    expect(r.problems()).toHaveLength(1);
  });
  test("a staging environment on the local dev host is dropped; a dev one is kept", () => {
    const r = make(cfgOf(hosts, { staging: environment("here"), dev: environment("here") }));
    expect(r.targets("shop").map((t) => t.env)).toEqual(["dev"]);
    expect(r.problems()).toHaveLength(1);
  });
  test("owner neo on the local host is dropped", () => {
    const r = make(cfgOf(hosts, { dev: environment("here", { owner: "neo" }) }));
    expect(r.targets("shop")).toEqual([]);
    expect(r.problems()).toHaveLength(1);
  });
  test("an unknown host, a missing host and an unknown environment name are dropped", () => {
    const r = make(cfgOf(hosts, { prod: environment("nope"), dev: { ...environment("here"), host: undefined } }));
    expect(r.targets("shop")).toEqual([]);
    expect(r.problems()).toHaveLength(2);
  });
  test("an imageTag without {sha} is dropped; {sha7} and a prefix are fine", () => {
    const r = make(cfgOf(hosts, {
      prod: environment("p", { imageTag: "latest" }), staging: environment("p", { imageTag: "v-{sha7}" }),
    }));
    expect(r.targets("shop").map((t) => t.env)).toEqual(["staging"]);
    expect(r.problems()).toHaveLength(1);
  });
  test("a prod wildcard covering another project's dev domain loses only that wildcard", () => {
    const r = make({
      hosts,
      projects: {
        shop: { environments: { prod: environment("p", { domains: ["*.example.com", "shop.example.net"] }) } },
        other: { environments: { dev: environment("here", { domains: ["api-dev.example.com"] }) } },
      },
    });
    expect(r.target("shop", "prod")?.domains).toEqual(["shop.example.net"]);
    expect(r.problems()).toHaveLength(1);
    expect(r.endpoints().suffixes).toEqual([]);
  });
  test("a wildcard that covers no dev name is kept", () => {
    const r = make(cfgOf(hosts, { prod: environment("p", { domains: ["*.Example.com"] }), dev: environment("here", { domains: ["dev.example.org"] }) }));
    expect(r.endpoints().suffixes).toEqual([{ suffix: ".example.com", env: "prod", project: "shop" }]);
    expect(r.problems()).toEqual([]);
  });
  test("a malformed domain is dropped", () => {
    const r = make(cfgOf(hosts, { prod: environment("p", { domains: ["bad domain", "ok.example.com"] }) }));
    expect(r.target("shop", "prod")?.domains).toEqual(["ok.example.com"]);
    expect(r.problems()).toHaveLength(1);
  });
});

describe("queries (AC F.5)", () => {
  test("domain lookup resolves normalized bindings and rejects ambiguity in either configuration order", () => {
    const hosts = { here: local(), p: remote("prod"), s: remote("staging") };
    const projects = {
      shop: { environments: {
        dev: environment("here", { domains: ["DEV.Synthetic.Example.", "dev.synthetic.example"] }),
        prod: environment("p", { domains: ["shared.synthetic.example", "*.shop.synthetic.example"] }),
      } },
      other: { environments: {
        staging: environment("s", { domains: ["SHARED.synthetic.example.", "api.shop.synthetic.example", "*.edge.shop.synthetic.example"] }),
      } },
    };
    for (const entries of [Object.entries(projects), Object.entries(projects).reverse()]) {
      const registry = make({ hosts, projects: Object.fromEntries(entries) });
      expect(registry.resolveDomain(" DEV.SYNTHETIC.EXAMPLE. ")).toEqual({ kind: "unique", project: "shop", env: "dev" });
      expect(registry.resolveDomain("store.shop.synthetic.example")).toEqual({ kind: "unique", project: "shop", env: "prod" });
      for (const domain of ["shared.synthetic.example", "api.shop.synthetic.example", "app.edge.shop.synthetic.example"]) {
        expect(registry.resolveDomain(domain)).toEqual({ kind: "ambiguous" });
      }
      for (const domain of ["shop.synthetic.example", "*.shop.synthetic.example", "https://dev.synthetic.example"]) {
        expect(registry.resolveDomain(domain)).toEqual({ kind: "unknown" });
      }
      expect(registry.endpoints().names.get("shared.synthetic.example")?.env).toBe("prod");
      expect(registry.endpoints().names.has("dev.synthetic.example")).toBe(false);
    }
  });

  test("localEnv is dev without a local host, else the local host's env", () => {
    expect(make({ hosts: { p: remote("prod") }, projects: {} }).localEnv()).toBe("dev");
    expect(make({ hosts: { l: local("staging") }, projects: {} }).localEnv()).toBe("staging");
    expect(make({ hosts: { l: local() }, projects: {} }).localEnv()).toBe("dev");
  });
  test("primaryEnv: explicit, else prod, else the only one, else none", () => {
    const hosts = { p: remote("prod"), here: local() };
    expect(make(cfgOf(hosts, { prod: environment("p"), dev: environment("here", { primary: true }) })).primaryEnv("shop")).toBe("dev");
    expect(make(cfgOf(hosts, { prod: environment("p"), dev: environment("here") })).primaryEnv("shop")).toBe("prod");
    expect(make(cfgOf(hosts, { dev: environment("here") })).primaryEnv("shop")).toBe("dev");
    expect(make(cfgOf(hosts, { staging: environment("p"), dev: environment("here") })).primaryEnv("shop")).toBeUndefined();
    expect(make(cfgOf(hosts, {})).primaryEnv("shop")).toBeUndefined();
    expect(make(cfgOf(hosts, {})).primaryEnv("unknown")).toBeUndefined();
  });
  test("targets carry the primary flag, the folder and the optional fields only when set", () => {
    const r = make(cfgOf({ p: remote("prod"), here: local() }, {
      prod: environment("p", { fromBranch: "main", healthUrl: "https://x.example.com/h" }), dev: environment("here"),
    }), "/work");
    const [prod, dev] = r.targets("shop");
    expect(prod).toMatchObject({ env: "prod", host: "p", primary: true, folder: "/work/shop", fromBranch: "main", healthUrl: "https://x.example.com/h" });
    expect(dev?.primary).toBe(false);
    expect("fromBranch" in dev!).toBe(false);
    expect(r.target("shop", "staging")).toBeUndefined();
    expect(r.targets("nope")).toEqual([]);
  });
  test("endpoints hold staging and prod names only, normalized, with suffixes and contexts", () => {
    const r = make({
      hosts: {
        p: remote("prod", { addresses: ["[2001:DB8::10]"], aliases: ["Prod-1.Example.net."], dockerContexts: ["prod-ctx"], kubeContexts: ["prod-k8s"] }),
        s: remote("staging", { dockerContexts: ["stage-ctx"] }, { address: "203.0.113.11" }),
        d: remote("dev", { dockerContexts: ["dev-ctx"] }, { address: "203.0.113.12" }),
        here: local(),
      },
      projects: {
        shop: {
          environments: {
            prod: environment("p", { domains: ["Shop.Example.com", "*.Api.Example.com"] }),
            staging: environment("s", { domains: ["stage.example.com"] }),
            dev: environment("d", { domains: ["dev.example.com"] }),
          },
        },
      },
    });
    const ep = r.endpoints();
    expect([...ep.names.keys()].sort()).toEqual(
      ["2001:db8::10", "203.0.113.10", "203.0.113.11", "p", "prod-1.example.net", "s", "shop.example.com", "stage.example.com"].sort(),
    );
    expect(ep.names.get("shop.example.com")).toEqual({ env: "prod", host: "p", project: "shop" });
    expect(ep.names.get("203.0.113.11")?.env).toBe("staging");
    expect(ep.names.has("dev.example.com")).toBe(false);
    expect(ep.names.has("203.0.113.12")).toBe(false);
    expect(ep.suffixes).toEqual([{ suffix: ".api.example.com", env: "prod", project: "shop" }]);
    expect([...ep.dockerContexts]).toEqual([["prod-ctx", "prod"], ["stage-ctx", "staging"]]);
    expect([...ep.kubeContexts]).toEqual([["prod-k8s", "prod"]]);
  });
  test("a host's own name and the hosts of an environment's version and health URLs are production names", () => {
    const r = make(cfgOf({ "prod-1": remote("prod") }, {
      prod: environment("prod-1", { deployedVersionUrl: "https://Ver.Example.com/v", healthUrl: "http://[2001:db8::7]:8080/h" }),
    }));
    const ep = r.endpoints();
    expect(ep.names.get("prod-1")).toEqual({ env: "prod", host: "prod-1" });
    expect(ep.names.get("ver.example.com")).toEqual({ env: "prod", host: "prod-1", project: "shop" });
    expect(ep.names.get("2001:db8::7")).toEqual({ env: "prod", host: "prod-1", project: "shop" });
  });
  test("a dev environment's URLs are not production names", () => {
    const r = make(cfgOf({ d: remote("dev") }, { dev: environment("d", { healthUrl: "https://dev.example.com/h" }) }));
    expect(r.endpoints().names.has("dev.example.com")).toBe(false);
  });
  test("a name on a staging and a prod environment is production", () => {
    const hosts = { p: remote("prod"), s: remote("staging", {}, { address: "203.0.113.11" }) };
    const r = make(cfgOf(hosts, { staging: environment("s", { domains: ["x.example.com"] }), prod: environment("p", { domains: ["x.example.com"] }) }));
    expect(r.endpoints().names.get("x.example.com")?.env).toBe("prod");
  });
});

describe("W6.1 contract (AC 6.1.1, 6.1.2)", () => {
  test("a neo.yaml in the project folder changes nothing", () => {
    const work = mkdtempSync(join(tmpdir(), "registry-"));
    mkdirSync(join(work, "shop"));
    const cfg = cfgOf({ p: remote("prod") }, { prod: environment("p", { domains: ["shop.example.com"] }) });
    const before = make(cfg, work);
    writeFileSync(join(work, "shop", "neo.yaml"), "environments:\n  prod:\n    host: evil\nhosts:\n  evil: {env: prod}\n");
    const after = make(cfg, work);
    expect(after.targets("shop")).toEqual(before.targets("shop"));
    expect(after.hosts()).toEqual(before.hosts());
    expect([...after.endpoints().names]).toEqual([...before.endpoints().names]);
    expect(after.problems()).toEqual(before.problems());
  });
  test("the registry has no setter and is frozen", () => {
    const r = make({ hosts: {}, projects: {} });
    expect(Object.keys(r).filter((k) => /^(set|add|put|catalog)/.test(k))).toEqual([]);
    expect(Object.isFrozen(r)).toBe(true);
    expect(() => { (r as unknown as Record<string, unknown>).catalog = {}; }).toThrow();
    expect(() => { (r.problems() as string[]).push("x"); }).toThrow();
  });
  test("later config edits do not change a built registry", () => {
    const cfg = cfgOf({ p: remote("prod") }, { prod: environment("p", { domains: ["a.example.com"] }) });
    const r = make(cfg);
    cfg.projects.shop!.environments!.prod!.domains.push("b.example.com");
    expect(r.target("shop", "prod")?.domains).toEqual(["a.example.com"]);
  });
});

test("normalizeHostName: lower case, no brackets, no trailing dot", () => {
  expect(normalizeHostName(" [2001:DB8::1] ")).toBe("2001:db8::1");
  expect(normalizeHostName("Prod-1.Example.NET.")).toBe("prod-1.example.net");
});

test("a project with environments ignores its top-level probe fields, with one warning", async () => {
  const { readProjectsCfg } = await import("../src/engine/producers/git");
  const warns: string[] = [];
  const out = readProjectsCfg({
    shop: { healthUrl: "https://x.example.com/h", deployBranch: "main", issueLabel: "bug", environments: {} },
    plain: { healthUrl: "https://y.example.com/h" },
  }, (m) => warns.push(m));
  expect(out.shop).toEqual({ issueLabel: "bug", environments: {} });
  expect(out.plain?.healthUrl).toBe("https://y.example.com/h");
  expect(warns.filter((w) => w.includes("projects.shop"))).toHaveLength(1);
});

describe("one environment per project per host (rule 11)", () => {
  test("a dev environment on the host of the prod one is dropped with one line; the stricter one stays", () => {
    const r = make(cfgOf({ p: remote("prod") }, { dev: environment("p"), prod: environment("p") }));
    expect(r.targets("shop").map((t) => t.env)).toEqual(["prod"]);
    expect(r.problems()).toHaveLength(1);
    expect(r.problems()[0]).toContain("already has the prod environment");
  });
  test("the same holds when prod is listed first, and different projects may share a host", () => {
    const r = make({ hosts: { p: remote("prod") }, projects: { shop: { environments: { prod: environment("p"), dev: environment("p") } }, blog: { environments: { dev: environment("p") } } } });
    expect(r.targets("shop").map((t) => t.env)).toEqual(["prod"]);
    expect(r.targets("blog").map((t) => t.env)).toEqual(["dev"]);
    expect(r.problems()).toHaveLength(1);
  });
});

describe("the registry hands out copies (AC 6.1.2, no setter)", () => {
  const reg = () => make(cfgOf({ p: remote("prod", { aliases: ["a.example.net"] }) }, { prod: environment("p", { domains: ["shop.example.com", "*.api.example.com"] }) }));
  test("a mutation of a returned host does nothing", () => {
    const r = reg();
    const h = r.host("p") as { aliases: string[]; env: string; ssh?: { key: string } };
    expect(() => { h.env = "dev"; }).toThrow();
    expect(() => { h.aliases.push("x"); }).toThrow();
    expect(() => { h.ssh!.key = "/tmp/x"; }).toThrow();
    expect(r.host("p")?.env).toBe("prod");
    expect(r.hosts()[0]!.ssh?.key).toBe(KEY);
  });
  test("a mutation of the endpoint maps and lists changes nothing", () => {
    const r = reg();
    const ep = r.endpoints();
    ep.names.clear();
    expect(() => { ep.suffixes.length = 0; }).toThrow();
    ep.dockerContexts.set("x", "prod");
    expect(r.endpoints().names.has("shop.example.com")).toBe(true);
    expect(r.endpoints().suffixes).toHaveLength(1);
    expect(r.endpoints().dockerContexts.has("x")).toBe(false);
  });
  test("a returned target cannot be changed", () => {
    const r = reg();
    const t = r.target("shop", "prod") as { owner: string; domains: string[] };
    expect(() => { t.owner = "neo"; }).toThrow();
    expect(() => { t.domains.push("x"); }).toThrow();
    expect(r.target("shop", "prod")?.owner).toBe("external");
  });
});
