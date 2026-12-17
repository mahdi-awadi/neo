// Render the actual presentation component with synthetic data, with all network requests blocked.
// No device module, pairing secret or backend is available in this fixture.
import { build } from "esbuild";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const output = resolve(process.argv[2] ?? "dist/screens");
await mkdir(output, { recursive: true });
const source = `
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { CompanionScreen } from "./src/CompanionScreen";
import { language } from "./src/language";
const { mode, locale } = window.fixture;
const rtl = locale === "ar";
const now = Date.UTC(2026, 10, 1, 15, 8);
const question = rtl ? "أي فرع نستخدم لاختبارات التكامل؟" : "Which branch should the integration tests use?";
const options = ["sandbox", "develop"];
const project = {
  name: "storefront", health: "attention", revision: "9ab4b5f878e1f0b8c134b62c3c172d332fcfb31e",
  queued: 2, passed: 26, failed: 1, clients: ["Web", "Android", "iOS"],
};
const evidence = {target:"dev", result:"fail", checkedAt: now - 10_000, verification: 42,
  failedChecks:[rtl ? "توافق العملات" : "Currency compatibility"],
  diff:{base:"acb94a5a889e510706c8897ce85e90fd6588fcfd",files:3,added:37,removed:9,binary:0}};
const inbox = {v:2, evidence, expiresAt: now + 600000, project, decisions: [{ id: "example", question, options }]};
const review = {scope:"answer", evidence, project: project.name, revision: project.revision, failed: project.failed,
  answer: options[0], question, expiresAt: now + 60000};
const active = mode !== "locked";
const state = { paired: mode !== "pair", online: mode !== "offline", busy: false, fresh: mode !== "offline",
  syncedAt: now, inbox, review: mode === "review" ? review : null, notice: null };
createRoot(document.getElementById("root")).render(
  <I18nextProvider i18n={language(locale)}>
    <CompanionScreen active={active} phone={{}} state={state} now={now} />
  </I18nextProvider>);
`;
const result = await build({
  stdin: { contents: source, loader: "tsx", resolveDir: process.cwd() },
  bundle: true, write: false, jsx: "automatic", minify: true, loader: { ".png": "dataurl" },
  alias: { "react-native": "react-native-web" }, define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
try {
  for (const locale of ["en", "ar"]) for (const mode of ["pair", "inbox", "review", "offline", "locked"]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, timezoneId: "UTC" });
    const faults = [];
    page.on("pageerror", e => faults.push(String(e)));
    await page.route("**/*", route => { faults.push("Network request"); return route.abort(); });
    await page.setContent('<html><head><style>body{margin:0;background:#080b10}#root{display:flex;flex-direction:column;min-height:100vh}</style></head><body><div id="root"></div></body></html>');
    await page.evaluate(f => { window.fixture = f; }, { mode, locale });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    await page.locator("#root *").first().waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
    assert.deepEqual(faults, []);
    assert(await page.locator("#root").innerText());
    const body = await page.locator("body").innerText();
    assert.equal(body.includes("storefront"), !["locked", "pair"].includes(mode));
    assert.equal(body.includes(locale === "ar" ? "توافق العملات" : "Currency compatibility"), !["locked", "pair"].includes(mode));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (mode !== "locked") {
      assert.equal(await page.getByTestId("direction").evaluate(el => getComputedStyle(el).direction), locale === "ar" ? "rtl" : "ltr");
    }
    await page.screenshot({ path: resolve(output, locale + "-" + mode + ".png"), fullPage: true });
    await page.close();
    console.log(locale + " " + mode + " OK");
  }
} finally { await browser.close(); }
