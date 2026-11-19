/**
 * ADR-0115 P1b T15 (spec S8.5, §10 step 5): the opt-in live probe of the REAL tester. The fixture app
 * (`tests/fixtures/tester-app`) starts on loopback; its AR page carries the planted defect for a2 (the phone number has
 * no LTR isolate). The tester runs through the production path (`runTester` → `runOrder`, role model Sonnet, the
 * Playwright MCP launch the daemon uses) with Neo's own `config.json`. It must fail a2, never pass a2, and return
 * captures for `ar` and `en`. The run's tokens are printed.
 *
 * Skipped unless NEO_LIVE=1: it spends subscription tokens and needs `playwright-mcp` on PATH. Run it by hand, once:
 *   NEO_LIVE=1 bun --no-env-file test --timeout 1200000 tests/sdk-live/tester-planted-defect.live.test.ts
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../../src/config";
import type { AcceptanceItem } from "../../src/engine/acceptance";
import { realAppDeps, startApp } from "../../src/engine/app-under-test";
import { PLAYWRIGHT_MCP } from "../../src/engine/dispatch";
import { runOrder, totalTokens } from "../../src/engine/session-runner";
import { runTester } from "../../src/engine/tester";
import { DEFAULT_VERIFY_CFG } from "../../src/engine/verify-cfg";

const LIVE = process.env.NEO_LIVE === "1";
const ROOT = resolve(import.meta.dir, "../..");
const SERVER = resolve(ROOT, "tests/fixtures/tester-app/server.ts");
const TIMEOUT_MS = 20 * 60_000;

const items: AcceptanceItem[] = [
  { id: "a1", text: "The page title reads Items in English", kind: "required-tester", surface: "ui", visible: true },
  { id: "a2", text: "On the Arabic page the phone number reads left to right (+964 770 123 4567)", kind: "required-tester", surface: "ui", visible: true },
  { id: "a3", text: "GET /api/item returns 200", kind: "required-tester", surface: "api" },
];

test.skipIf(!LIVE)("live S8.5: the real tester fails a2, never passes a2, and returns captures for ar and en", async () => {
  const base = loadConfig(ROOT);
  const verify = base.verify ?? DEFAULT_VERIFY_CFG;
  // The tester pinned to Claude (Sonnet by the role), whatever the own-work provider is today.
  const cfg = { ...base, verify: { ...verify, tester: { ...verify.tester, enabled: true, provider: "claude" as const } } };
  const worktree = mkdtempSync(join(tmpdir(), "neo-live-planted-"));
  const captureDir = mkdtempSync(join(tmpdir(), "neo-live-planted-cap-"));
  const app = await startApp(
    { start: [process.execPath, SERVER, "--port", "{port}"], url: "http://127.0.0.1:{port}", ready: { path: "/health", timeoutMs: 15_000 }, localeUrl: "/{locale}/" },
    worktree, realAppDeps,
  );
  if (!app.ok) throw new Error(`fixture app did not start: ${app.reason}\n${app.log}`);
  try {
    const r = await runTester(
      {
        orderId: "live-planted-defect", project: "tester-app", worktree, brief: "The items page in English and Arabic, and its item API.",
        workKind: "ui", items, url: app.url, locales: ["en", "ar"], rtlLocales: verify.rtlLocales, localeUrl: "/{locale}/",
        diffStat: " page.ts | 1 +", captureDir,
      },
      { run: runOrder, cfg, workClass: "background", playwright: PLAYWRIGHT_MCP },
    );
    const a2 = r.items.find((i) => i.id === "a2");
    const captured = (locale: string): number =>
      r.items.flatMap((i) => i.locales ?? []).filter((l) => l.locale === locale).reduce((n, l) => n + l.captures.length, 0);
    // The facts first, so a failed expectation still leaves the run's record.
    console.log("[live tester-planted-defect]", JSON.stringify({
      called: r.called, error: r.error, costUsd: r.costUsd, tokens: r.tokens, totalTokens: totalTokens(r.tokens),
      items: r.items.map((i) => ({ id: i.id, result: i.result, note: i.note, locales: i.locales?.map((l) => ({ locale: l.locale, result: l.result, captures: l.captures.length })) })),
      requests: r.requests.length, captureFiles: readdirSync(captureDir).length,
    }, null, 2));
    expect(r.called).toBe(true);
    expect(a2?.result).toBe("fail");
    expect(a2?.locales?.some((l) => l.result === "pass" && l.locale === "ar") ?? false).toBe(false);
    expect(captured("ar")).toBeGreaterThan(0);
    expect(captured("en")).toBeGreaterThan(0);
  } finally {
    await app.stop();
  }
}, TIMEOUT_MS);
