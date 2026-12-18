import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("CLI imports an unchanged Actions response using approved settings and no credential in Solo", () => {
  const root = mkdtempSync(join(tmpdir(), "service-cli-"));
  const dir = join(root, "settings");
  const json = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value));
  function invoke(tool: "services" | "connections", ...args: string[]) {
    const run = Bun.spawnSync([process.execPath, "--no-env-file", resolve("tools", tool, "index.ts"), "--store-dir", dir, ...args],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { HOME: root, PATH: process.env.PATH } });
    const output = run.stdout.toString();
    expect(output + run.stderr.toString()).not.toMatch(/private example|person@/);
    return { exit: run.exitCode, value: JSON.parse(output) };
  }
  try {
    const selection = { project: "shop", environment: "dev", name: "checks", account: "demo", credentialRef: "SHOP_CHECKS",
      scope: "actions:read", revision: "c".repeat(40), target: { service: "github", repository: "demo/shop", run: "700" } };
    json("config.json", { solo: { enabled: true } });
    json("selection.json", selection);
    const plan = invoke("services", "plan", "selection.json");
    expect(plan.exit).toBe(0);
    json("descriptor.json", plan.value);
    expect(invoke("connections", "configure", "descriptor.json").value).toEqual({ ok: true, revision: 1 });
    const receipt = { project: "shop", environment: "dev", name: "checks", account: "demo", url: "https://api.github.com/repos/demo/shop/actions/runs/700",
      revision: selection.revision, observedAt: Date.now() - 1000 };
    const run = { id: 700, status: "completed", conclusion: "failure", repository: { full_name: "demo/shop" },
      head_repository: { full_name: "demo/shop" }, head_sha: selection.revision, pull_requests: [], actor: { email: "person@example.invalid" } };
    json("receipt.json", receipt);
    json("response.json", run);
    const load = (file: string) => invoke("services", "import", "selection.json", "1", "receipt.json", file);
    expect(load("response.json").value).toMatchObject({ source: "import", binding: "reported", state: "failed" });
    expect(load("response.json").exit).toBe(0);
    expect(invoke("services", "summary", "shop").value).toHaveLength(1);
    expect(invoke("services", "read", "selection.json", "1").exit).toBe(1);
    json("large.json", { ...run, text: "x".repeat(300_000) });
    json("error.json", { message: "private example" });
    symlinkSync(join(root, "response.json"), join(root, "link.json"));
    for (const bad of ["large.json", "error.json", "link.json"]) expect(load(bad).exit).toBe(1);
    expect(invoke("connections", "revoke", "shop", "dev", "checks").exit).toBe(0);
    expect(invoke("services", "summary", "shop").value).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("CLI reads Meta secrets on stdin and emits only the dated action for a verified delivery", async () => {
  const { createHmac, randomBytes } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "service-hook-")), dir = join(root, "settings");
  const value = randomBytes(32).toString("hex");
  const signature = (body: string) => "sha256=" + createHmac("sha256", value).update(body).digest("hex");
  const json = (name: string, data: unknown) => writeFileSync(join(root, name), JSON.stringify(data));
  function invoke(tool: "services" | "connections", ...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", resolve("tools", tool, "index.ts"), "--store-dir", dir, ...args],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { HOME: root, PATH: process.env.PATH },
        stdin: Buffer.from(JSON.stringify({ value })) });
    const text = proc.stdout.toString();
    expect(text + proc.stderr.toString()).not.toContain(value);
    expect(text + proc.stderr.toString()).not.toContain("private event");
    return { exit: proc.exitCode, result: JSON.parse(text) };
  }
  try {
    const key = invoke("services", "webhook-key");
    expect(key.exit).toBe(0);
    json("config.json", { solo: { enabled: true } });
    const renewAt = new Date(Date.now() + 10000).toISOString();
    const selection = { project: "shop", environment: "dev", name: "webhook", account: "demo", credentialRef: "SHOP_HOOK",
      scope: "feed.read", revision: "d".repeat(40), target: { service: "meta", app: "47", object: "page", graph: "v23.0", renewAt,
        webhook: { ...key.result, entryId: "72", field: "feed" } } };
    json("selection.json", selection);
    const plan = invoke("services", "plan", "selection.json");
    json("descriptor.json", plan.result);
    expect(invoke("connections", "configure", "descriptor.json").exit).toBe(0);
    const body = JSON.stringify({ object: "page", entry: [{ id: "72", time: Date.now(), changes: [{ field: "feed", value: "private event" }] }] });
    json("event.json", { app: "47", body, signature: signature(body) });
    const importEvent = () => invoke("services", "event", "selection.json", "1", "event.json");
    expect(importEvent().result).toMatchObject({ source: "webhook", renewAt: Date.parse(renewAt), state: "manual", service: "meta" });
    json("event.json", { app: "47", body, signature: signature(body + " ") });
    expect(importEvent().exit).toBe(1);
    expect(invoke("services", "summary", "shop").result).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("Play import compares the local upload with both the configured digest and provider export", () => {
  const root = mkdtempSync(join(tmpdir(), "play-artifact-")), dir = join(root, "settings");
  const artifact = join(root, "private-upload.aab");
  const bytes = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(300_000, 42)]);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const json = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value));
  function invoke(tool: "services" | "connections", ...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", resolve("tools", tool, "index.ts"), "--store-dir", dir, ...args],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { HOME: root, PATH: process.env.PATH } });
    const output = proc.stdout.toString();
    expect(output + proc.stderr.toString()).not.toContain("private-upload");
    expect(output).not.toContain(digest);
    return { exit: proc.exitCode, result: JSON.parse(output) };
  }
  try {
    const base = { project: "shop", environment: "dev", name: "play", account: "demo", revision: "c".repeat(40) };
    const edit = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/example.shop/edits/45";
    json("selection", { ...base, credentialRef: "SHOP_PLAY", scope: "fixture.read",
      target: { service: "play", package: "example.shop", track: "beta", versionCode: "42", edit: "45", bundleSha256: digest } });
    json("descriptor", invoke("services", "plan", "selection").result);
    expect(invoke("connections", "configure", "descriptor").exit).toBe(0);
    json("receipt", { ...base, observedAt: Date.now(), url: edit + "/tracks/beta" });
    json("track", { track: "beta", releases: [{ versionCodes: ["42"], status: "halted" }] });
    const supply = (sha256: string) => json("list", { url: edit + "/bundles", bundles: [{ versionCode: 42, sha256 }] });
    const load = (path: string) => invoke("services", "import-bundle", "selection", "1", "receipt", "track", "list", path);
    writeFileSync(artifact, bytes);
    supply("a".repeat(64));
    expect(load(artifact).exit).toBe(1);
    supply(digest);
    symlinkSync(artifact, join(root, "link.aab"));
    expect(load(join(root, "link.aab")).exit).toBe(1);
    expect(load("private-upload.aab").exit).toBe(1);
    writeFileSync(join(root, "other.zip"), bytes);
    expect(load(join(root, "other.zip")).exit).toBe(1);
    writeFileSync(artifact, bytes.subarray(0, -1));
    expect(load(artifact).exit).toBe(1);
    expect(invoke("services", "summary", "shop").result).toEqual([]);
    writeFileSync(artifact, bytes);
    expect(load(artifact).result).toMatchObject({ localBundleMatched: true, bundleMatched: true, state: "halted" });
    const [saved] = invoke("services", "summary", "shop").result;
    expect(saved.bundleMatched).toBe(true);
    expect(saved.localBundleMatched).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);
