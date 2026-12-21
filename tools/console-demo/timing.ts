// Local, signed-in phone visits to the disposable console. Never accept a URL,
// use an operator session, or include page content in the report.
import { chromium, type Browser, type Page } from "playwright-core";
import { percentiles } from "../bench/portfolio/trace";
import { startConsoleDemo } from "./demo";

const links = {
  fresh: { kbps: 1600, latencyMs: 80 },
  slow: { kbps: 512, latencyMs: 120 },
  return: null,
};
type Profile = keyof typeof links;
const usage = "usage: bun --no-env-file tools/console-demo/timing.ts [fresh|slow|return] [1-30]";
class TimingError extends Error {}

export function consoleTimingArgs(args: string[]): { profile: Profile; count: number } {
  const [profile = "fresh", amount = "7"] = args;
  if (args.length > 2 || (profile !== "fresh" && profile !== "slow" && profile !== "return")
      || !/^(?:[1-9]|[12]\d|30)$/.test(amount)) throw new TimingError(usage);
  return { profile, count: Number(amount) };
}

export function consoleVisits(count: number) {
  const measured = Array.from({ length: count }, (_, i) => i % 2 ? "ar" as const : "en" as const);
  return { warmup: [...new Set(measured)], measured };
}

interface PageTiming {
  ready: number; acknowledged: number; reply: number; dashboard: number;
  echoes: number; replies: number;
}
interface Visit extends PageTiming {
  controlled: boolean; scriptBytes: number; posts: number; successes: number;
  starts: number; errors: number;
}

export function summarizeVisits(profile: Profile, visits: Visit[]) {
  if (!visits.length) throw new TimingError("No measurements");
  for (const v of visits) {
    const cached = profile === "return";
    if (v.controlled !== cached || !Number.isSafeInteger(v.scriptBytes)
        || (cached ? v.scriptBytes !== 0 : v.scriptBytes <= 0)) throw new TimingError("Unexpected cache state");
    if (v.posts !== 1 || v.successes !== 1 || v.replies !== 1 || v.echoes !== 1 || v.starts !== 0 || v.errors !== 0)
      throw new TimingError("Expected one local command, one echo and one reply with no errors or workers");
    // The stream can beat the response to the POST.
    if (![v.ready, v.acknowledged, v.reply, v.dashboard].every(ms => Number.isFinite(ms) && ms > 0)
        || v.acknowledged < v.ready || v.reply < v.ready) throw new TimingError("Invalid navigation timing");
  }
  return {
    profile, link: links[profile], samples: visits.length,
    readyMs: percentiles(visits.map(v => v.ready)),
    acknowledgedMs: percentiles(visits.map(v => v.acknowledged)),
    replyMs: percentiles(visits.map(v => v.reply)),
    dashboardMs: percentiles(visits.map(v => v.dashboard)),
  };
}

// This runs in the page. A form behind the splash or without a handler is
// not ready. Use the same navigation clock for every event, including /msg.
function observe() {
  const now = () => Math.round(performance.now());
  const state: PageTiming = { ready: 0, acknowledged: 0, reply: 0, dashboard: 0, echoes: 0, replies: 0 };
  Object.assign(window, { neoTiming: state });
  function reachable(element: HTMLElement) {
    const r = element.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && element.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }
  function frame() {
    if (!state.ready) {
      const form = document.querySelector<HTMLFormElement>("#ff");
      const box = form?.querySelector<HTMLTextAreaElement>("#msg");
      const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (form?.onsubmit && box && !box.disabled && button && !button.disabled && reachable(box) && reachable(button)) {
        state.ready = now();
        box.value = "/help";
        box.dispatchEvent(new Event("input", { bubbles: true }));
        button.click();
      }
    }
    if (!state.dashboard && document.querySelector("#pins .pinr")) state.dashboard = now();
    if (state.ready) {
      const msg = performance.getEntriesByName(location.origin + "/msg", "resource")[0] as PerformanceResourceTiming | undefined;
      if (msg) state.acknowledged = Math.round(msg.responseEnd);
      state.echoes = [...document.querySelectorAll("#feed .me")].filter(n => n.textContent?.includes("/help")).length;
      state.replies = [...document.querySelectorAll("#feed .out")].filter(n => n.textContent?.includes("/list")).length;
      if (!state.reply && state.echoes && state.replies) state.reply = now();
    }
    if (!state.reply || !state.dashboard || !state.acknowledged) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

async function prepare(page: Page, profile: Profile, loginUrl: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
  const link = links[profile];
  if (!link) {
    await page.goto(loginUrl);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller && document.querySelector("#pins .pinr") !== null);
    return;
  }
  // Authenticate without fetching the application or measuring login.
  const login = await fetch(loginUrl, { redirect: "manual" });
  const pair = login.headers.get("set-cookie")?.split(";")[0];
  if (login.status !== 302 || !pair || pair.indexOf("=") <= 0) throw new TimingError("Demo login failed");
  const eq = pair.indexOf("=");
  await page.context().addCookies([{
    name: pair.slice(0, eq), value: pair.slice(eq + 1), domain: new URL(loginUrl).hostname, path: "/",
    httpOnly: true, secure: true, sameSite: "Lax",
  }]);
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  const rate = link.kbps * 1000 / 8;
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: link.latencyMs, downloadThroughput: rate, uploadThroughput: rate,
  });
}

async function visit(browser: Browser, profile: Profile, lang: "en" | "ar"): Promise<Visit> {
  const demo = startConsoleDemo();
  try {
    const url = new URL(demo.loginUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new TimingError("Expected the loopback demo");
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, hasTouch: true,
      locale: lang, serviceWorkers: profile === "return" ? "allow" : "block",
    });
    try {
      const page = await context.newPage();
      await context.addCookies([{ name: "neo_lang", value: lang, url: url.origin }]);
      let posts = 0, successes = 0, errors = 0;
      page.on("pageerror", () => { errors++; });
      page.on("request", r => { if (r.method() === "POST" && r.url() === url.origin + "/msg") posts++; });
      page.on("response", r => { if (r.ok() && r.url() === url.origin + "/msg") successes++; });
      await prepare(page, profile, demo.loginUrl);
      await page.addInitScript(observe);
      await page.goto(url.origin, { waitUntil: "commit" });
      await page.waitForFunction(() => {
        const t = (window as Window & { neoTiming?: PageTiming }).neoTiming;
        return t?.acknowledged && t.reply && t.dashboard;
      });
      const timing = await page.evaluate(() => {
        const script = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === "/app.js");
        const t = (window as Window & { neoTiming?: PageTiming }).neoTiming!;
        return { ...t, lang: document.documentElement.lang, controlled: !!navigator.serviceWorker.controller,
          scriptBytes: (script as PerformanceResourceTiming | undefined)?.transferSize ?? -1 };
      });
      if (timing.lang !== lang) throw new TimingError("Unexpected language");
      return { ...timing, posts, successes, errors, starts: demo.workerStarts() };
    } finally { await context.close(); }
  } finally { await demo.stop(); }
}

async function run({ profile, count }: ReturnType<typeof consoleTimingArgs>) {
  const browser = await chromium.launch({ executablePath: chromium.executablePath(),
    args: ["--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  try {
    const samples: Visit[] = [];
    // Each language has its own compressed script. Verify the warmups too.
    const { warmup, measured } = consoleVisits(count);
    for (const lang of warmup) summarizeVisits(profile, [await visit(browser, profile, lang)]);
    for (const lang of measured) {
      const sample = await visit(browser, profile, lang);
      summarizeVisits(profile, [sample]);
      samples.push(sample);
    }
    return summarizeVisits(profile, samples);
  } finally { await browser.close(); }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run(consoleTimingArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    // Playwright failures can contain one-time login URLs.
    console.error(error instanceof TimingError ? error.message : "Console timing failed. Check local Chromium and the browser tests.");
    process.exitCode = 1;
  }
}
