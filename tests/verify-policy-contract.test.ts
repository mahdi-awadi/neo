import { describe, expect, test } from "bun:test";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { describePolicy, parseChecksFile, policyDiff, resolvePolicy, type PolicyGit } from "../src/engine/verify-policy";

const cfg = DEFAULT_VERIFY_CFG;
const file = (contract: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, checks: [{ name: "t", run: ["true"] }], groups: { contract }, ...extra });
const git = (text: string): PolicyGit => ({ show: (_f, _s, p) => (p === ".neo/checks.json" ? text : p === "package.json" ? JSON.stringify({ scripts: { "contract:check": "x" } }) : undefined), ls: () => [] });
const err = (text: string) => {
  const r = parseChecksFile(text);
  if (!("error" in r)) throw new Error("expected an error");
  return r.error;
};

describe("sided contract checks (6.4.1)", () => {
  test("provider and consumer entries with apis parse", () => {
    const r = parseChecksFile(file([
      { name: "oas", side: "provider", apis: ["shop-api"], run: ["oasdiff", "breaking", "{base}", "{head}", "--fail-on", "ERR"] },
      { name: "fits", side: "consumer", apis: ["authkit-api"], run: ["bun", "x", "{contract}", "--env={env}"] },
      { name: "pact", side: "consumer", run: ["pact-broker", "--version", "{sha}", "--to-environment", "{env}"] },
    ]));
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.groups?.contract?.[0]).toMatchObject({ side: "provider", apis: ["shop-api"] });
    expect(r.groups?.contract?.[2]?.apis).toBeUndefined();
  });
  test("a package script alias is allowed with a side", () => {
    expect("error" in parseChecksFile(file([{ name: "a", side: "consumer", run: "contract:check" }]))).toBe(false);
  });
  test.each([
    ["unknown placeholder", { name: "a", side: "provider", run: ["x", "{nope}"] }],
    ["{contract} on provider", { name: "a", side: "provider", run: ["x", "{contract}"] }],
    ["{base} on consumer", { name: "a", side: "consumer", run: ["x", "{base}"] }],
    ["{head} on consumer", { name: "a", side: "consumer", run: ["x", "{head}"] }],
    ["placeholder without a side", { name: "a", run: ["x", "{env}"] }],
    ["bad api name", { name: "a", side: "provider", apis: ["Bad Name"], run: ["x"] }],
    ["empty apis", { name: "a", side: "provider", apis: [], run: ["x"] }],
    ["duplicate apis", { name: "a", side: "provider", apis: ["a1", "a1"], run: ["x"] }],
    ["apis without a side", { name: "a", apis: ["a1"], run: ["x"] }],
    ["bad side", { name: "a", side: "both", run: ["x"] }],
  ])("invalid: %s", (_n, entry) => {
    expect(err(file([entry]))).toContain('groups.contract "a"');
    const r = resolvePolicy("/f", "abc1234", git(file([entry])), cfg);
    expect(r.kind).toBe("invalid");
  });
  test("side is refused outside groups.contract; a placeholder in checks without a side is refused", () => {
    expect(err(JSON.stringify({ version: 1, checks: [{ name: "t", run: ["true"], side: "provider" }] }))).toContain("only in groups.contract");
    expect(err(JSON.stringify({ version: 1, checks: [{ name: "t", run: ["x", "{sha}"] }] }))).toContain("with a side");
  });
  test("an unsided check keeps braces that are not engine placeholders", () => {
    expect("error" in parseChecksFile(JSON.stringify({ version: 1, checks: [{ name: "t", run: ["jq", "{a}"] }] }))).toBe(false);
  });
  test("a policy without side/apis hashes exactly as before the change (pinned W1 hash)", () => {
    const text = JSON.stringify({
      version: 1, setup: [{ name: "install", run: ["bun", "install"] }], checks: [{ name: "test", run: "test", timeoutMs: 1000 }],
      groups: { contract: [{ name: "c1", run: ["oasdiff", "breaking", "a", "b"] }] }, paths: { tests: ["tests/**"] },
    });
    const g: PolicyGit = { show: (_f, _s, p) => (p === ".neo/checks.json" ? text : p === "package.json" ? JSON.stringify({ scripts: { test: "bun test" } }) : undefined), ls: () => [] };
    const r = resolvePolicy("/f", "abc1234", g, cfg);
    expect(r.kind === "ok" && r.hash).toBe("98f6bf869b63ebe615448a2296c3bed726c38880421cc961a360f14c6b6b7246");
  });
  test("side and apis change the hash, the diff and the operator text", () => {
    const a = resolvePolicy("/f", "abc1234", git(file([{ name: "a", run: ["x"] }])), cfg);
    const b = resolvePolicy("/f", "abc1234", git(file([{ name: "a", side: "consumer", apis: ["a1"], run: ["x"] }])), cfg);
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error("not ok");
    expect(a.hash).not.toBe(b.hash);
    expect(policyDiff(a.policy, b.policy).join("\n")).toContain("consumer a1");
    expect(describePolicy(b.policy)).toContain("consumer a1");
    expect(b.policy.groups.contract[0]).toMatchObject({ side: "consumer", apis: ["a1"] });
  });
});
