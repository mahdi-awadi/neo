// The Activity feed's auto-follow in a real browser: it follows new visible rows only while the reader is at
// the bottom, else keeps the reading position and counts them on the jump button. Runs the real console
// (tools/console-demo) with Chromium from the local Playwright cache; skipped when that browser is not
// installed. Live rows are delivered through the app's own EventSource, with chosen ids.
import { expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";
import { browserTests } from "./browser-process";

const exe = chromium.executablePath();
const { run, check } = browserTests(import.meta.path, existsSync(exe));
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
/** Earlier history exists only when the demo holds more rows than the first connection asks for (12). */
const HISTORY = Array.from({ length: 40 }, (_, i) => ({ project: "alpha", text: `seeded row ${i}<br>second line<br>third line` }));
/** Above every id the demo seeds: feed ids are time-based, in microseconds. */
const BASE = (Date.now() + 86_400_000) * 1000;

let demo: ConsoleDemo;
let browser: Browser;
beforeAll(async () => {
  if (!run) return;
  browser = await chromium.launch({ executablePath: exe });
  demo = startConsoleDemo(0, { activity: HISTORY });
});
afterAll(async () => {
  demo?.stop();
  await browser?.close();
});

interface Row { id: number; project?: string; tall?: number }
type Win = { __streams: Record<string, EventSource> };

/** A console page with two projects in the sidebar and a handle on the app's two feed streams. */
async function open(options: BrowserContextOptions = DESKTOP): Promise<Page> {
  const page = await (await browser.newContext({ ...options, locale: "en" })).newPage();
  await page.addInitScript(() => {
    const w = window as unknown as Win;
    w.__streams = {};
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        w.__streams[String(url).startsWith("/stream") ? "live" : "earlier"] = this;
      }
    };
    const real = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (!String(input).includes("/api/state") || !res.ok) return res;
      const projects = ["alpha", "beta"].map((name, id) => ({ id: id + 1, name, folder: `/work/${name}`, state: "idle", active: false, stop: { target: name } }));
      return new Response(JSON.stringify({ ...(await res.json()), projects }), { status: res.status, headers: res.headers });
    }) as typeof window.fetch;
  });
  await page.goto(demo.loginUrl);
  await page.waitForFunction(() => {
    const s = document.getElementById("splash");
    return (!s || s.hidden || s.classList.contains("out")) && document.querySelector("#feed")!.textContent!.includes("seeded row 0");
  });
  await frames(page);
  return page;
}
const frames = (page: Page, n = 3) =>
  page.evaluate((count) => new Promise<void>((done) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : done());
    step(count);
  }), n);

/** Deliver message events as the server would, then let the follow and the layout settle. */
async function send(page: Page, rows: Row[], stream = "live"): Promise<void> {
  await page.evaluate(({ rows, stream }) => {
    const es = (window as unknown as Win).__streams[stream]!;
    for (const r of rows) {
      const text = `row-${r.id} ` + Array.from({ length: r.tall ?? 1 }, () => "line").join("<br>");
      es.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "message", project: r.project ?? "alpha", text, at: Date.now() }),
        lastEventId: String(r.id),
      }));
    }
  }, { rows, stream });
  await frames(page);
}
const many = (from: number, count: number, extra: Partial<Row> = {}): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: from + i, ...extra }));

const view = (page: Page) =>
  page.evaluate(() => {
    const feed = document.getElementById("feed")!;
    const jump = feed.parentElement!.querySelector<HTMLButtonElement>(".jump")!;
    const rows = [...feed.querySelectorAll<HTMLElement>(".row")].filter((r) => r.style.display !== "none");
    const box = feed.getBoundingClientRect();
    const last = rows.at(-1)!.getBoundingClientRect();
    return {
      gap: Math.round(feed.scrollHeight - feed.scrollTop - feed.clientHeight),
      following: jump.hidden,
      unread: Number(jump.querySelector(".jbadge")!.textContent || 0),
      lastInView: last.bottom <= box.bottom + 1 && last.bottom > box.top,
      rows: feed.querySelectorAll(".row").length,
    };
  });
const atBottom = async (page: Page) => {
  const v = await view(page);
  expect({ following: v.following, unread: v.unread, lastInView: v.lastInView }).toEqual({ following: true, unread: 0, lastInView: true });
};
/** Scroll the reader up by hand (a real scroll event), well beyond the threshold. */
async function scrollUp(page: Page, by = 600): Promise<void> {
  await page.evaluate((px) => { document.getElementById("feed")!.scrollTop -= px; }, by);
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#vactivity .jump")!.hidden);
  await frames(page);
}
/** The first row wholly inside the view, remembered by its text, and where it is on screen. */
const reading = (page: Page) =>
  page.evaluate(() => {
    const feed = document.getElementById("feed")!;
    const top = feed.getBoundingClientRect().top;
    // Positions are relative to the feed: panels above it may change height with the screen.
    const row = [...feed.querySelectorAll<HTMLElement>(".row")].find((r) => r.style.display !== "none" && r.getBoundingClientRect().top >= top)!;
    row.dataset.mark = "1";
    return row.getBoundingClientRect().top - top;
  });
const markedTop = (page: Page) =>
  page.evaluate(() => {
    const row = document.querySelector("#feed .row[data-mark]");
    return row ? row.getBoundingClientRect().top - document.getElementById("feed")!.getBoundingClientRect().top : null;
  });
const stays = async (page: Page, before: number) => expect(Math.abs((await markedTop(page))! - before)).toBeLessThanOrEqual(1);

async function filterTo(page: Page, project: string): Promise<void> {
  if (await page.locator("#menu").isVisible()) await page.locator("#menu").click();
  await page.locator("#side .proj", { hasText: project }).click();
  await page.locator("#fbar.on").waitFor();
  await frames(page);
}

check("filtered: a delayed visible row behind a hidden one is followed at the bottom", async () => {
  const page = await open();
  await filterTo(page, "alpha");
  await send(page, many(BASE, 20));
  await atBottom(page);
  await send(page, [{ id: BASE + 22, project: "beta" }]);
  await send(page, [{ id: BASE + 21, tall: 8 }]);
  await atBottom(page);
  await page.context().close();
});

check("filtered: a delayed visible row behind a hidden one is counted when reading above", async () => {
  const page = await open();
  await filterTo(page, "alpha");
  await send(page, many(BASE, 20));
  await scrollUp(page);
  const before = await reading(page);
  await send(page, [{ id: BASE + 22, project: "beta" }]);
  await send(page, [{ id: BASE + 21, tall: 8 }]);
  expect((await view(page)).unread).toBe(1);
  await stays(page, before);
  await page.context().close();
});

check("returning to the bottom by hand or by the jump button follows again", async () => {
  const page = await open();
  await send(page, many(BASE, 20));
  await scrollUp(page);
  await send(page, many(BASE + 20, 2));
  expect((await view(page)).unread).toBe(2);
  await page.evaluate(() => { const f = document.getElementById("feed")!; f.scrollTop = f.scrollHeight; });
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("#vactivity .jump")!.hidden);
  await send(page, many(BASE + 30, 1, { tall: 8 }));
  await atBottom(page);
  await scrollUp(page);
  await send(page, many(BASE + 40, 3));
  await page.locator("#vactivity .jump").click();
  await page.waitForFunction(() => {
    const f = document.getElementById("feed")!;
    return f.scrollHeight - f.scrollTop - f.clientHeight <= 1;
  });
  await send(page, many(BASE + 50, 1, { tall: 8 }));
  await atBottom(page);
  await page.context().close();
});

/** Fill the feed past its window, so every later row also evicts the oldest one. */
async function fill(page: Page): Promise<number> {
  const size = await page.evaluate(() => Number(document.documentElement.dataset.feedWindow));
  await send(page, many(BASE, size + 5, { tall: 2 }));
  return BASE + size + 5;
}
/** One row per animation frame, sent from inside the frame: the row and its eviction are laid out before the
 *  scroll handler and the follow. Returns the number of frames that ended not following. */
async function burst(page: Page, from: number, talls: number[]): Promise<number> {
  const lost = await page.evaluate(({ from, talls }) => new Promise<number>((done) => {
    const es = (window as unknown as Win).__streams.live!;
    const jump = document.querySelector<HTMLButtonElement>("#vactivity .jump")!;
    let i = 0;
    let lost = 0;
    const step = () => {
      if (!jump.hidden) lost++;
      if (i === talls.length) return done(lost);
      es.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "message", project: "alpha", text: `row-${from + i} ` + Array.from({ length: talls[i]! }, () => "line").join("<br>"), at: Date.now() }),
        lastEventId: String(from + i),
      }));
      i++;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), { from, talls });
  await frames(page);
  return lost;
}

check("a full window at the bottom: tall rows keep the feed following", async () => {
  const page = await open();
  const next = await fill(page);
  await atBottom(page);
  expect(await burst(page, next, Array.from({ length: 30 }, () => 8))).toBe(0);
  await atBottom(page);
  expect(await burst(page, next + 100, Array.from({ length: 40 }, (_, i) => [1, 12, 1, 3][i % 4]!))).toBe(0);
  await atBottom(page);
  await page.context().close();
}, 60_000);

check("a full window above the bottom: the reading position holds and the count grows", async () => {
  const page = await open();
  const next = await fill(page);
  await scrollUp(page, 900);
  const before = await reading(page);
  await send(page, many(next, 10, { tall: 8 }));
  expect((await view(page)).unread).toBe(10);
  await stays(page, before);
  await send(page, many(next + 10, 5, { tall: 8 }));
  expect((await view(page)).unread).toBe(15);
  await stays(page, before);
  await page.context().close();
}, 60_000);

check("a wheel up while rows keep arriving at capacity is not snapped back", async () => {
  const page = await open();
  const next = await fill(page);
  await page.locator("#feed").hover();
  const arriving = burst(page, next, Array.from({ length: 60 }, () => 3));
  await page.mouse.wheel(0, -900);
  await arriving;
  const v = await view(page);
  expect(v.following).toBe(false);
  expect(v.gap).toBeGreaterThan(40);
  expect(v.unread).toBeGreaterThan(0);
  await page.context().close();
}, 60_000);

check("earlier history replayed while reading above is never counted", async () => {
  const page = await open();
  await scrollUp(page, 200);
  const before = await reading(page);
  await send(page, many(1, 5, { tall: 4 }), "earlier");
  expect((await view(page)).unread).toBe(0);
  await stays(page, before);
  await send(page, [{ id: BASE }]);
  expect((await view(page)).unread).toBe(1);
  await page.context().close();
});

check("phone: keyboard open and close, and rotation, keep the latest row in view", async () => {
  const page = await open(PHONE);
  await send(page, many(BASE, 20, { tall: 3 }));
  for (const size of [{ width: 390, height: 500 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await frames(page, 6);
    await atBottom(page);
  }
  await send(page, many(BASE + 20, 1, { tall: 6 }));
  await atBottom(page);
  await page.context().close();
});

check("phone: a shrinking view does not move a reader above the bottom", async () => {
  const page = await open(PHONE);
  await send(page, many(BASE, 20, { tall: 3 }));
  await scrollUp(page);
  await send(page, many(BASE + 20, 2));
  const before = await reading(page);
  await page.setViewportSize({ width: 390, height: 500 });
  await frames(page, 6);
  expect((await view(page)).unread).toBe(2);
  await stays(page, before);
  await page.context().close();
});

check("a panel that opens or closes above the feed keeps the latest row in view", async () => {
  const page = await open(PHONE);
  await page.locator("#pinh").waitFor();
  await send(page, many(BASE, 20, { tall: 3 }));
  for (let i = 0; i < 2; i++) {
    await page.locator("#pinh").click();
    await frames(page, 6);
    await atBottom(page);
  }
  await page.context().close();
});

check("a panel rebuilt by new data keeps the feed following", async () => {
  const page = await open(PHONE);
  await page.locator("#pins .pinr").first().waitFor();
  await send(page, many(BASE, 20, { tall: 3 }));
  // Closed and opened again: the case that reproduced the lost follow.
  for (let i = 0; i < 2; i++) {
    await page.locator("#pinh").click();
    await frames(page, 6);
    await atBottom(page);
  }
  const pins = await page.locator("#pinh .n").textContent();
  // A real approval: its card joins the feed and the needs-you strip is rebuilt above it.
  const approval = await demo.escalate("Run a command?", "neo");
  await page.locator("#feed .escc").waitFor();
  await page.waitForFunction((n) => document.querySelector("#pinh .n")!.textContent !== n, pins);
  await frames(page, 6);
  await atBottom(page);
  await demo.answerOnTelegram({ kind: "escalation", id: approval.id, verdict: "allow" });
  await page.context().close();
});

check("rows received on another tab: following returns to the latest row", async () => {
  const page = await open();
  await send(page, many(BASE, 20, { tall: 3 }));
  await page.locator('.tab[data-v="recent"]').click();
  await send(page, many(BASE + 20, 4, { tall: 3 }));
  await page.locator('.tab[data-v="activity"]').click();
  await frames(page, 6);
  await atBottom(page);
  await page.context().close();
});

check("rows received on another tab: a reader above keeps the position and the count", async () => {
  const page = await open();
  await send(page, many(BASE, 20, { tall: 3 }));
  await scrollUp(page);
  const before = await reading(page);
  await page.locator('.tab[data-v="recent"]').click();
  await send(page, many(BASE + 20, 4, { tall: 3 }));
  await page.locator('.tab[data-v="activity"]').click();
  await frames(page, 6);
  expect((await view(page)).unread).toBe(4);
  await stays(page, before);
  await page.context().close();
});

check("a project chosen from another tab opens at the latest row", async () => {
  const page = await open();
  await send(page, many(BASE, 20, { tall: 3 }));
  await scrollUp(page);
  await page.locator('.tab[data-v="recent"]').click();
  await filterTo(page, "alpha");
  await frames(page, 6);
  await atBottom(page);
  await page.context().close();
});

check("reduced motion: the jump is instant and the feed follows again", async () => {
  const page = await open({ ...DESKTOP, reducedMotion: "reduce" });
  await send(page, many(BASE, 20, { tall: 3 }));
  await scrollUp(page);
  await send(page, many(BASE + 20, 2));
  await page.locator("#vactivity .jump").click();
  expect((await view(page)).gap).toBeLessThanOrEqual(1);
  await send(page, many(BASE + 30, 1, { tall: 8 }));
  await atBottom(page);
  await page.context().close();
});

/** Rows in the feed, and the window the server configured for it. */
const feedSize = (page: Page) =>
  page.evaluate(() => ({ rows: document.querySelectorAll("#feed .row").length, window: Number(document.documentElement.dataset.feedWindow) }));

check("a full window: a reader above keeps the reading row while the Activity tab is hidden", async () => {
  const page = await open();
  const next = await fill(page);
  await scrollUp(page, 900);
  const before = await reading(page);
  await page.locator('.tab[data-v="recent"]').click();
  await send(page, many(next, 20, { tall: 3 }));
  await page.locator('.tab[data-v="activity"]').click();
  await frames(page, 6);
  expect((await view(page)).unread).toBe(20);
  await stays(page, before);
  await page.context().close();
}, 60_000);

check("a full window: a reader above keeps the reading row without scroll anchoring", async () => {
  const page = await open();
  // A browser without scroll anchoring (iOS Safari).
  await page.addStyleTag({ content: "#feed, #feed * { overflow-anchor: none !important }" });
  const next = await fill(page);
  await scrollUp(page, 900);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector("#feed .row")!).overflowAnchor)).toBe("none");
  const before = await reading(page);
  await send(page, many(next, 10, { tall: 8 }));
  expect((await view(page)).unread).toBe(10);
  await stays(page, before);
  await page.context().close();
}, 60_000);

check("a window exceeded while reading above is trimmed to size once the reader follows again", async () => {
  const page = await open();
  const next = await fill(page);
  await scrollUp(page, 900);
  await send(page, many(next, 10));
  const held = await feedSize(page);
  expect(held.rows).toBeGreaterThan(held.window);
  await page.locator("#vactivity .jump").click();
  await page.waitForFunction(() => {
    const f = document.getElementById("feed")!;
    return f.scrollHeight - f.scrollTop - f.clientHeight <= 1;
  });
  await send(page, many(next + 10, 1));
  expect((await feedSize(page)).rows).toBe(held.window);
  await atBottom(page);
  await page.context().close();
}, 60_000);

check("the feed never holds more than twice its window, even before a frame runs", async () => {
  const page = await open();
  await send(page, many(BASE, 20));
  await scrollUp(page);
  // A background tab: rows arrive and no animation frame runs, so the count is read in the same task.
  const { most, size } = await page.evaluate((base) => {
    const es = (window as unknown as Win).__streams.live!;
    const size = Number(document.documentElement.dataset.feedWindow);
    let most = 0;
    for (let i = 0; i < 2 * size + 50; i++) {
      es.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "message", project: "alpha", text: `row-${base + i}`, at: Date.now() }),
        lastEventId: String(base + i),
      }));
      most = Math.max(most, document.getElementById("feed")!.getElementsByClassName("row").length);
    }
    return { most, size };
  }, BASE + 100);
  expect(most).toBe(2 * size);
  await page.context().close();
}, 60_000);

check("filtered and full: a hidden row's eviction never reads as the reader scrolling up", async () => {
  const page = await open();
  await filterTo(page, "alpha");
  const size = (await feedSize(page)).window;
  await send(page, many(BASE, size + 5, { tall: 8 }));
  await atBottom(page);
  // A hidden row inside a frame; then a tall visible one after that frame's layout, before the next scroll events.
  const lost = await page.evaluate((from) => new Promise<number>((done) => {
    const es = (window as unknown as Win).__streams.live!;
    const jump = document.querySelector<HTMLButtonElement>("#vactivity .jump")!;
    let id = from;
    const msg = (project: string, tall: number) => es.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "message", project, text: `row-${id} ` + Array.from({ length: tall }, () => "line").join("<br>"), at: Date.now() }),
      lastEventId: String(id++),
    }));
    let i = 0;
    let lost = 0;
    const step = () => {
      if (!jump.hidden) lost++;
      if (i++ === 6) return done(lost);
      msg("beta", 1);
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        msg("alpha", 30);
        requestAnimationFrame(() => requestAnimationFrame(step));
      };
      channel.port2.postMessage(0);
    };
    requestAnimationFrame(step);
  }), BASE + size + 5);
  expect(lost).toBe(0);
  await atBottom(page);
  await page.context().close();
}, 60_000);

check("unfolding a code block in the last row stops following: the next row does not move the reader", async () => {
  const page = await open();
  await send(page, many(BASE, 20, { tall: 3 }));
  await page.evaluate((id) => {
    const code = Array.from({ length: 60 }, (_, i) => `code line ${i}`).join("\n");
    (window as unknown as Win).__streams.live!.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "message", project: "alpha", text: `row-${id} <pre class="code"><code>${code}</code></pre>`, at: Date.now() }),
      lastEventId: String(id),
    }));
  }, BASE + 20);
  await page.locator("#feed button.more").waitFor();
  await frames(page);
  await atBottom(page);
  const top = () => page.evaluate(() => document.getElementById("feed")!.scrollTop);
  await page.locator("#feed button.more").click();
  await frames(page, 6);
  expect((await view(page)).following).toBe(false);
  const held = await top();
  await send(page, many(BASE + 21, 1));
  expect(await top()).toBe(held);
  expect((await view(page)).unread).toBe(1);
  await page.context().close();
});

check("a filter change trims an over-full feed first: the rows it shows do not vanish on the next row", async () => {
  const page = await open();
  const size = (await feedSize(page)).window;
  await send(page, [{ id: BASE, project: "beta" }, ...many(BASE + 1, size - 1)]);
  await scrollUp(page);
  await send(page, many(BASE + size, 10));
  expect((await feedSize(page)).rows).toBeGreaterThan(size);
  await filterTo(page, "beta");
  const shown = () => page.evaluate(() => ({
    rows: [...document.querySelectorAll<HTMLElement>("#feed .row")].filter((r) => r.style.display !== "none").map((r) => r.textContent),
    placeholder: document.getElementById("ph")!.style.display !== "none",
  }));
  const before = await shown();
  expect((await feedSize(page)).rows).toBe(size);
  await send(page, many(BASE + size + 10, 1));
  expect(await shown()).toEqual(before);
  await page.context().close();
}, 60_000);

/** The reader at the very top with unread rows: emptying the view there moves nothing, so no scroll event follows. */
async function readAtTop(page: Page, from: number): Promise<void> {
  await scrollUp(page, 1_000_000);
  await send(page, many(from, 10));
  expect(await page.evaluate(() => document.getElementById("feed")!.scrollTop)).toBe(0);
  expect((await view(page)).unread).toBe(10);
}

// beta's only row is removed by the trim of the filter change; or beta has no row at all.
for (const [name, oldest] of [["its rows are trimmed by the change", "beta"], ["it had no rows", "alpha"]] as const) {
  check(`a filter change to an empty view reopens it and follows: ${name}`, async () => {
    const page = await open();
    await filterTo(page, "alpha");
    const size = (await feedSize(page)).window;
    await send(page, [{ id: BASE, project: oldest }, ...many(BASE + 1, size - 1)]);
    await readAtTop(page, BASE + size);
    await filterTo(page, "beta");
    expect(await page.locator("#feed .row:visible").count()).toBe(0);
    await send(page, many(BASE + size + 10, 40, { project: "beta" }));
    await atBottom(page);
    await page.context().close();
  }, 60_000);
}
