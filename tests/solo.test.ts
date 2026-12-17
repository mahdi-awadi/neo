import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { route } from "../src/engine/provider-router";
import { createWorkerSdkSelection, setWorkerSdk } from "../src/engine/sdk-choice";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function config(solo?: unknown, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "neo-solo-"));
  dirs.push(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ solo, ...extra }));
  return loadConfig(dir);
}
const order = { id: "solo", source: "neo" as const, task: "test", folder: "/tmp", chatId: 1, createdAt: 1 };
const until = new Date(Date.now() + 60_000).toISOString();
const solo = { enabled: true, overageDisabledUntil: { subscription: until, codex: until } };

test("solo is opt-in, suppresses API relays and never mutates the default provider", () => {
  const opts = { tools: { relayEnabled: true } };
  const cfg = config(solo, opts);
  expect(cfg.tools?.relayEnabled).toBe(false);
  expect(cfg.stitchApiKey).toBe("");
  expect(cfg.geminiApiKey).toBe("");
  expect(route(order, cfg)).toEqual({ provider: "subscription" });
  expect(setWorkerSdk(cfg, "codex").ok).toBe(true);
  expect(route(order, cfg)).toEqual({ provider: "codex" });
  const legacy = config(undefined, opts);
  expect(legacy.tools?.relayEnabled).toBe(true);
  expect(legacy.providers.ownWork).toBe("subscription");
  expect(setWorkerSdk(legacy, "claude-api").ok).toBe(true);
  expect(route(order, legacy)).toEqual({ provider: "subscription" });
});

test("an unavailable saved choice holds all work until the operator explicitly selects an allowed SDK", () => {
  for (const saved of ["claude-api", "credits", "unknown"]) {
    const ledger = openLedger(":memory:");
    ledger.setMeta("worker_sdk_provider", saved, 1);
    const cfg = config(solo);
    const selector = createWorkerSdkSelection(cfg, ledger, undefined, { NEO_CLAUDE_API_KEY: "fake" });
    expect(route(order, cfg)).toHaveProperty("refuse");
    expect(cfg.claudeAuth?.mode).toBe("subscription");
    for (const raw of ["claude-api", "claude-credits", "credits"]) {
      expect(selector.set(raw)).toMatchObject({ ok: false, changed: false });
      expect(setWorkerSdk(cfg, raw).ok).toBe(false);
      expect(ledger.getMeta("worker_sdk_provider")?.value).toBe(saved);
    }
    const chosen = selector.set("claude");
    expect(chosen.ok).toBe(true);
    expect(chosen.sdk.choices.map(x => x.provider)).toEqual(["subscription", "codex"]);
    expect(route(order, cfg)).toEqual({ provider: "subscription" });
    expect(ledger.getMeta("worker_sdk_provider")?.value).toBe("subscription");
  }
});

test("strict config rejects ambiguity and refuses missing, stale or provider-mismatched billing confirmation", () => {
  expect(() => config({ enabled: "true" })).toThrow(/solo/i);
  for (const subscription of [undefined, "yesterday", new Date(0).toISOString()]) {
    const cfg = config({ enabled: true, overageDisabledUntil: { subscription, codex: until } });
    expect(route(order, cfg)).toHaveProperty("refuse");
    expect(setWorkerSdk(cfg, "claude").ok).toBe(false);
    expect(setWorkerSdk(cfg, "codex").ok).toBe(true);
    expect(route(order, cfg)).toEqual({ provider: "codex" });
  }
  expect(route(order, config(solo, { claudeAuth: { mode: "api" } }))).toHaveProperty("refuse");
  expect(route(order, config(solo, { providers: { ownWork: "gemini" } }))).toHaveProperty("refuse");
  expect(route({ ...order, source: "customer" }, config(solo))).toHaveProperty("refuse");
});

test("a broken configuration cannot silently disable solo admission", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-solo-config-"));
  dirs.push(dir);
  expect(loadConfig(dir).solo?.enabled).toBe(false);
  for (const corrupt of ['{"solo":{"enabled":true}, "token":"private"', 'null', '[]', 'true']) {
    writeFileSync(join(dir, "config.json"), corrupt);
    expect(() => loadConfig(dir)).toThrow(/^Cannot load config\.json\.$/);
  }
});

test("an impossible future billing confirmation date cannot be normalized into a valid one", () => {
  for (const subscription of ["2099-02-30T01:00:00Z", "2099-03-01T24:00:00Z"]) {
    expect(route(order, config({ enabled: true, overageDisabledUntil: { subscription } }))).toHaveProperty("refuse");
  }
});
