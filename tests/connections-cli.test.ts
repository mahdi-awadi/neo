import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { schemaHash } from "../src/engine/connections";

test("CLI provisions from stdin, rejects Solo reads and hides values from all output across processes", () => {
  const home = mkdtempSync(join(tmpdir(), "conn-cli-"));
  const dir = join(home, "store");
  const script = resolve(import.meta.dir, "../tools/connections/index.ts");
  const value = "synthetic-" + crypto.randomUUID();
  const run = (args: string[], stdin = "") => {
    const p = Bun.spawnSync([process.execPath, "--no-env-file", script, "--store-dir", dir, ...args], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe",
    });
    expect(p.stderr.toString() + p.stdout.toString()).not.toContain(value);
    return { code: p.exitCode, body: JSON.parse(p.stdout.toString()) };
  };
  try {
    mkdirSync(dir, 0o700);
    const scope = ["shop", "staging", "ci"];
    const json = { project: scope[0], environment: scope[1], name: scope[2], provider: "ci", account: "dev",
      version: "v1", maxCostMicros: 0, maxCallsPerMinute: 10, scopes: ["status.read"],
      endpoint: "https://ci.example.invalid", credentialRef: "SHOP_CI",
      actions: [{ name: "status", scope: "status.read", method: "GET", path: "/status", schemaHash: schemaHash({}), costMicros: 0 }],
    };
    writeFileSync(join(home, "config.json"), '{"solo":{"enabled":true}}');
    writeFileSync(join(home, "settings.json"), JSON.stringify(json));
    expect(run(["hash", "settings.json"]).body.schemaHash).toBe(schemaHash(json));
    expect(run(["configure", "settings.json"]).body).toEqual({ ok: true, revision: 1 });
    expect(run(["rotate", ...scope, "1", value]).code).not.toBe(0);
    const payload = JSON.stringify({ value, scopes: json.scopes, expiresAt: Date.now() + 60_000 });
    expect(run(["rotate", ...scope, "1"], payload).body).toEqual({ ok: true, revision: 2 });
    expect(run(["list"]).body.connections[0]).toEqual({ connection: json, revision: 2 });
    expect(run(["read", ...scope, "status", "2"]).body).toEqual({ ok: false, reason: "denied" });
    expect(run(["revoke", ...scope]).body).toEqual({ ok: true, revision: 3 });
    expect(run(["list"]).body.connections).toEqual([]);
    expect(run(["audit"]).body.activity.some((e: { outcome: string }) => e.outcome === "revoked")).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);
