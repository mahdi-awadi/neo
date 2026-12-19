import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { workspaceFixture } from "./workspace-fixture";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";

const out = process.env.NEO_SHOTS_DIR;
const exe = chromium.executablePath();
const axe = join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js");
let browser: Browser;
const available = existsSync(exe) && existsSync(axe);
beforeAll(async () => { if (available) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

test("workspace language keys match", () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(ar).sort());
  expect(Object.keys(en.ops).sort()).toEqual(Object.keys(ar.ops).sort());
});

for (const lang of ["en", "ar"] as const) for (const phone of [false, true]) {
  const label = lang + "-" + (phone ? "phone" : "desktop");
  test.skipIf(!available)("workspace ten projects to a failed check and a stale action " + label, async () => {
    const fixture = workspaceFixture(lang, true, true);
    expect(fixture.deps.engine.start).toBeFunction();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: r => fixture.app.fetch(r) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({
      locale: lang, serviceWorkers: "block", reducedMotion: "reduce",
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 940 }, isMobile: phone, hasTouch: phone,
    });
    context.setDefaultTimeout(7000);
    let outbound = 0;
    const errors: string[] = [];
    const posts: number[] = [];
    const capture = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (out) await page.screenshot({ path: join(out, "workspace-" + label + "-" + name + ".png"), animations: "disabled" });
    };
    try {
      if (out) mkdirSync(out, { recursive: true });
      await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
      let baseline = false;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        if (!baseline) outbound++;
        return route.abort();
      });
      const [page, stale] = await Promise.all([context.newPage(), context.newPage()]);
      for (const p of [page, stale]) {
        p.on("pageerror", e => errors.push(e.message));
        p.on("response", r => { if (r.url().endsWith("/api/card-action")) posts.push(r.status()); });
      }
      const start = performance.now();
      await page.goto(url + "/workspace");
      const selected = page.locator('[data-project="shop-api"]');
      if (phone) await page.locator("#show-projects").click();
      await selected.waitFor();
      const loadMs = Math.round(performance.now() - start);
      expect(await page.locator("[data-project]").count()).toBe(10);
      expect(await page.locator("html").getAttribute("dir")).toBe(lang === "ar" ? "rtl" : "ltr");
      if (phone) await capture(page, "projects");
      await page.locator('[data-project="shop-web"]').press("Enter");
      await page.locator("h1:focus").filter({ hasText: "shop-web" }).waitFor();
      if (phone) await page.locator("#show-projects").click();
      const task = performance.now();
      await selected.focus();
      await page.keyboard.press("Enter");
      await page.locator("[data-check=fail]").getByText("Legacy price field", { exact: true }).waitFor();
      const failedCheckMs = Math.round(performance.now() - task);
      expect(await page.locator("[data-check=fail]").count()).toBe(1);
      expect(await page.locator('[data-client="shop-ios"]').count()).toBe(1);
      await capture(page, "project");
      await page.evaluate(readFileSync(axe, "utf8"));
      const violations = await page.evaluate("axe.run({runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))");
      expect(violations).toEqual([]);
      await stale.goto(url + "/workspace");
      await stale.locator("[data-option='1']").waitFor();
      await page.locator("[data-option='0']").click();
      await page.locator('[data-notice="saved"]').waitFor();
      await stale.locator("[data-option='1']").click();
      await stale.locator('[data-notice="stale"]').waitFor();
      expect(posts).toEqual([200, 409]);
      expect(fixture.workerStarts()).toBe(1);
      expect(fixture.ledger.decisionById(fixture.id)?.status).toBe("answered");
      await capture(stale, "stale");
      await page.locator("#pair").click();
      await page.locator("#pair-code").waitFor();
      await page.locator("#revoke").click();
      await page.locator('[data-notice="revoked"]').waitFor();
      expect(await page.locator("#pair-code").count()).toBe(0);
      const bytes = await page.evaluate(async () => (await (await fetch("/workspace/app.js")).arrayBuffer()).byteLength);
      expect(errors).toEqual([]);
      expect(outbound).toBe(0);
      baseline = true;
      const oldStart = performance.now();
      await page.goto(url);
      await page.locator('.tab[data-v="projects"]').click();
      await page.locator('#pjrows [data-project="shop-api"]').waitFor();
      const consoleProjectsMs = Math.round(performance.now() - oldStart);
      const consoleBytes = await page.evaluate(async () => (await (await fetch("/app.js")).arrayBuffer()).byteLength);
      if (out) writeFileSync(join(out, "workspace-" + label + ".json"), JSON.stringify({
        lang, phone, loadMs, failedCheckMs, consoleProjectsMs, bytes, consoleBytes, violations, posts, outbound,
      }, null, 2));
    } finally {
      await context.close();
      server.stop(true);
      fixture.stop();
    }
  }, 60_000);
}

for (const lang of ["en","ar"] as const) {
  test.skipIf(!available)("operator creates and withdraws a dev descriptor without provider traffic " + lang, async () => {
    const f = workspaceFixture(lang, true, true);
    f.deps.workspaceConnections = true;
    f.deps.serviceDirectory = f.folder("private-connections");
    const server = Bun.serve({ hostname:"127.0.0.1",port:0,fetch:req=>f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ locale:lang, viewport:lang === "en" ? {width:1440,height:940} : {width:390,height:844} });
    try {
      await context.addCookies([{name:"neo_session",value:f.token,url,httpOnly:true}]);
      let outbound = 0;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        outbound++;return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(url+"/workspace");
      await page.locator("#operations").click();
      const modal = page.locator("dialog[open]");
      await modal.locator("[data-add-connection]").click();
      const values = {name:"checks",provider:"github",account:"sandbox",endpoint:"https://api.example.com",
        credentialRef:"SHOP_CHECKS",version:"1",scope:"checks:read",action:"status",path:"/checks",schemaHash:"a".repeat(64)};
      for (const [field,value] of Object.entries(values)) await modal.locator('[name="'+field+'"]').fill(value);
      await modal.locator('button[type="submit"]').click();
      await modal.locator('[data-connection="checks"]').waitFor();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      if (out) await page.screenshot({path:join(out,"operations-"+lang+".png")});
      await modal.locator("[data-revoke]").click();
      await modal.locator("[data-confirm-revoke]").click();
      await modal.locator('[data-connection="checks"]').waitFor({state:"hidden"});
      await page.keyboard.press("Escape");
      await page.locator("#operations:focus").waitFor();
      // A past pilot decision cannot override a later failed rollout.
      f.deps.trialSummary = f.folder("snapshot.json");
      const arm = (activeMedian: number | null) => ({ verified:1, activeMedian, elapsedMedian:10 });
      writeFileSync(f.deps.trialSummary, JSON.stringify({v:1, at:f.now, pairs:2, decision:"proceed",
        release:"revert", savings:null, byProvider: {
          subscription:{pairs:1,jointPasses:1,timedJointPasses:1,direct:arm(8),neo:arm(6),activeReduction:.25},
          codex:{pairs:1,jointPasses:1,timedJointPasses:0,direct:arm(null),neo:arm(null),activeReduction:null},
        }}), {mode:0o600});
      await page.locator("#operations").click();
      await modal.locator('[data-rollout="revert"][role="alert"]').waitFor();
      const labels = (lang === "en" ? en : ar).ops;
      const timed = await modal.locator('[data-trial-provider="subscription"]').innerText();
      expect(timed).toContain(labels.timed);
      expect(timed).toContain(labels.active);
      const untimed = await modal.locator('[data-trial-provider="codex"]').innerText();
      expect(untimed).toContain(labels.untimed);
      expect(untimed).not.toContain(labels.active);
      expect(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      expect(await modal.innerText()).not.toMatch(/\/ (30|٣٠)/);
      await page.keyboard.press("Escape");
      await page.clock.install();
      const at = Date.now();
      writeFileSync(f.deps.trialSummary,JSON.stringify({v:1,at,pairs:0,decision:"proceed",release:"expand",
        releaseUntil:at+60_000,operatingIncluded:true,savings:0.000001,byProvider:null}));
      await page.locator("#operations").click();
      await modal.locator('[data-rollout="expand"]').waitFor({timeout:5000});
      const saved = await page.evaluate(locale => new Intl.NumberFormat(locale,
        {style:"currency",currency:"USD",maximumFractionDigits:6}).format(.000001),lang);
      expect(await modal.innerText()).toContain(saved);
      await page.clock.fastForward(61_000);
      await modal.locator("[data-rollout]").waitFor({state:"hidden",timeout:3000});
      expect(await modal.innerText()).toContain(labels.waiting);
      expect(await modal.innerText()).not.toContain(saved);
      expect(outbound).toBe(0);
    } finally { await context.close();server.stop(true);f.stop(); }
  }, 60_000);
}

for (const delay of ["tab hidden", "environment change"]) {
  test.skipIf(!available)("workspace protects pairing during a delayed " + delay, async () => {
    const f = workspaceFixture("en", true, true);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ serviceWorkers: "block" });
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      await page.goto(url + "/workspace");
      const pair = page.locator("#pair");
      await pair.waitFor();
      const hide = delay === "tab hidden";
      await page.route(hide ? "**/api/companion/code" : "**/api/workspace?environment=prod", async route => {
        const response = await route.fetch();
        ready.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      if (hide) {
        await pair.click();
        await ready.promise;
        await page.evaluate(() => {
          for (const hidden of [true, false]) {
            Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        release.resolve();
        await page.locator("#pair:enabled").waitFor();
        expect(await page.locator("#pair-code").count()).toBe(0);
        await pair.click();
        await page.locator("#pair-code").waitFor();
      } else {
        await page.locator(".toolbar select").selectOption("prod");
        await ready.promise;
        expect(await pair.isDisabled()).toBe(true);
        expect(await page.locator("#operations").isDisabled()).toBe(true);
        expect(await page.locator("[data-option]").first().isDisabled()).toBe(true);
        release.resolve();
        await page.locator("#pair:enabled").waitFor();
        expect(await page.locator(".toolbar select").inputValue()).toBe("prod");
      }
    } finally { release.resolve(); await context.close(); server.stop(true); f.stop(); }
  }, 60000);
}

test.skipIf(!available)("workspace rejects mismatched environment evidence and retries the requested target", async () => {
  const f = workspaceFixture("en", true, true);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
    const page = await context.newPage();
    await page.goto(url + "/workspace");
    const selector = page.locator(".toolbar select");
    await page.route("**/api/workspace?environment=staging", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), environment: "dev" } });
    }, { times: 1 });
    await selector.selectOption("staging");
    await page.getByText(en.unavailable).waitFor();
    expect(await page.locator("[data-option], #pair, #operations").count()).toBe(0);
    const retry = page.getByRole("button", { name: en.refresh });
    expect(await retry.count()).toBe(1);
    await retry.click();
    await selector.waitFor();
    expect(await selector.inputValue()).toBe("staging");
  } finally { await context.close(); server.stop(true); f.stop(); }
}, 60000);

for (const lang of ["en", "ar"] as const) {
  test.skipIf(!available)("workspace shows release evidence without mixing builds or rollout stages " + lang, async () => {
    const f = workspaceFixture(lang);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ locale: lang, viewport: { width: 390, height: 844 } });
    try {
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      await page.route("**/api/workspace?environment=dev", async route => {
        const response = await route.fetch();
        const data = await response.json();
        for (const project of data.projects) {
          const base = { source: "import", binding: "mapped", observedAt: f.now, revision: project.revision, count: 1 };
          project.services = [
            { ...base, service: "meta", state: "manual", graph: "v23.0", subscriptionActive: false, renewAt: data.at },
            { ...base, service: "meta", state: "manual", graph: "v23.0", subscriptionActive: true, renewAt: data.at + 1 },
            { ...base, service: "meta", state: "manual", source: "webhook", graph: "v23.0", renewAt: data.at - 1 },
            { ...base, service: "firebase", state: "failed", buildNumber: "42",
              crashlytics: { issues: 2, fatal: 3, nonfatal: 4, anr: 0 } },
            { ...base, service: "apple", state: "failed", appleStage: "expired", buildNumber: "18.5", appleAppMatched: true },
            { ...base, service: "apple", state: "rejected", appleStage: "betaReview" },
            { ...base, service: "play", state: "halted", versionCode: "41", track: "beta", rolloutFraction: 0 },
          ];
        }
        await route.fulfill({ json: data });
      });
      await page.goto(url + "/workspace");
      const labels = lang === "en" ? en : ar;
      const rows = page.locator(".secondary .check").filter({ hasText: "apple" });
      expect(await rows.first().innerText()).toContain("18.5");
      expect(await rows.first().innerText()).toContain(labels.appleStage.expired);
      expect(await rows.first().innerText()).toContain(labels.appleAppMatched);
      expect(await rows.last().innerText()).not.toContain(labels.appleAppMatched);
      expect(await rows.last().innerText()).toContain(labels.appleStage.betaReview);
      expect(await rows.last().innerText()).not.toContain("18.5");
      const play = await page.locator(".secondary .check").filter({ hasText: "play" }).first().innerText();
      expect(play).toContain("41");
      expect(play).toContain(labels.rolloutFraction);
      const meta = page.locator(".secondary .check").filter({ hasText: "meta" });
      expect(await meta.first().innerText()).toContain(labels.subscriptionInactive);
      expect(await meta.first().innerText()).toContain(labels.graphReviewDue);
      expect(await meta.nth(1).innerText()).toContain(labels.subscriptionActive);
      expect(await meta.nth(1).innerText()).toContain(labels.graphRenewal);
      expect(await meta.last().innerText()).not.toContain(labels.subscriptionActive);
      expect(await meta.last().innerText()).not.toContain(labels.subscriptionInactive);
      const crashes = await page.locator(".secondary .check").filter({ hasText: "firebase" }).first().innerText();
      for (const [label, value] of [[labels.crashIssues, 2], [labels.crashFatal, 3], [labels.crashNonfatal, 4], [labels.crashAnr, 0]])
        expect(crashes).toContain(label + " " + value);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await context.close(); server.stop(true); f.stop(); }
  }, 60000);
}
