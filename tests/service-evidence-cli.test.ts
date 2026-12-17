import { expect, test } from "bun:test";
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
