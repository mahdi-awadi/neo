// Standard chat scrolling: the console's feed and thread pane stick to the bottom only while the operator
// is at the bottom; reading above stays put, new lines count as unread behind a jump button.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bindJumpButton, createStickyScroll, STICKY_THRESHOLD_PX, type ScrollEl } from "../src/frontends/web/sticky-scroll";

const SHELL = readFileSync(join(import.meta.dir, "../src/frontends/web/index.html"), "utf8");

/** A fake scroll container: content height is settable, scrollTop clamps like a browser. */
function fakeEl(content: number, view = 500) {
  const listeners: Array<() => void> = [];
  const el = {
    scrollTop: 0,
    scrollHeight: content,
    clientHeight: view,
    calls: [] as Array<{ top?: number; behavior?: string }>,
    style: { overflowAnchor: "" },
    addEventListener(_t: "scroll", fn: () => void) {
      listeners.push(fn);
    },
    scrollTo(o: { top?: number; behavior?: "smooth" | "instant" }) {
      el.calls.push(o);
      if (o.behavior === "smooth") return; // the animation moves scrollTop later, in scroll events
      el.scrollTop = Math.max(0, Math.min(o.top ?? 0, el.scrollHeight - el.clientHeight));
    },
    /** The user scrolls: set the position, then the scroll event fires. */
    userScroll(top: number) {
      el.scrollTop = top;
      listeners.forEach((f) => f());
    },
  };
  return el satisfies ScrollEl & Record<string, unknown>;
}
const mk = (content = 1000, reduced = false) => {
  const el = fakeEl(content);
  const ctl = createStickyScroll(el, { reducedMotion: () => reduced });
  return { el, ctl };
};

test("at the bottom: new content scrolls to the bottom", () => {
  const { el, ctl } = mk();
  el.userScroll(500); // bottom of 1000/500
  el.scrollHeight = 1100;
  ctl.contentAdded();
  expect(el.scrollTop).toBe(600);
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
});

test("scrolled up beyond the threshold: scrollTop never moves, unread counts up", () => {
  const { el, ctl } = mk();
  el.userScroll(500 - STICKY_THRESHOLD_PX - 1);
  const before = el.scrollTop;
  el.scrollHeight = 1200;
  ctl.contentAdded();
  ctl.contentAdded(3);
  expect(el.scrollTop).toBe(before);
  expect(ctl.state()).toEqual({ atBottom: false, unread: 4 });
});

test("within the threshold still counts as the bottom", () => {
  const { el, ctl } = mk();
  el.userScroll(500 - STICKY_THRESHOLD_PX);
  el.scrollHeight = 1100;
  ctl.contentAdded();
  expect(el.scrollTop).toBe(600);
  expect(ctl.state().unread).toBe(0);
});

test("the threshold is an option, not a constant in the logic", () => {
  const el = fakeEl(1000);
  const ctl = createStickyScroll(el, { threshold: 200, reducedMotion: () => false });
  el.userScroll(350); // 150 from the bottom, inside 200
  el.scrollHeight = 1100;
  ctl.contentAdded();
  expect(el.scrollTop).toBe(600);
});

test("content prepended above keeps the visible line (scrollTop shifts by the delta)", () => {
  const { el, ctl } = mk();
  el.userScroll(0); // reading the oldest loaded line
  ctl.preserve(() => {
    el.scrollHeight = 1400; // 400px of older messages inserted above
  });
  expect(el.scrollTop).toBe(400);
  expect(ctl.state().unread).toBe(0);
});

test("content prepended above is compensated once, also when the browser's anchoring already moved the view", () => {
  const { el, ctl } = mk();
  el.userScroll(100);
  ctl.preserve(() => {
    el.scrollHeight = 1400;
    el.scrollTop = 500; // scroll anchoring applied the 400px itself
  });
  expect(el.scrollTop).toBe(500);
});

test("preserve at the bottom stays at the bottom", () => {
  const { el, ctl } = mk();
  el.userScroll(500);
  ctl.preserve(() => {
    el.scrollHeight = 1300;
  });
  expect(el.scrollTop).toBe(800);
});

test("jumpToLatest smooth-scrolls, re-enables sticky and clears unread", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  el.scrollHeight = 1200;
  ctl.contentAdded(2);
  ctl.jumpToLatest();
  expect(el.calls.at(-1)).toEqual({ top: 1200, behavior: "smooth" });
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
  // smooth animation events (scrollTop rising) must not turn sticky off
  el.userScroll(300);
  el.scrollHeight = 1300;
  ctl.contentAdded();
  expect(el.calls.at(-1)?.top).toBe(1300);
});

test("reduced motion: jumpToLatest is instant", () => {
  const { el, ctl } = mk(1000, true);
  el.userScroll(0);
  ctl.jumpToLatest();
  expect(el.calls.at(-1)?.behavior).toBe("instant");
});

test("reset (opening a view) goes to the bottom and resets sticky and unread", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  ctl.contentAdded(5);
  el.scrollHeight = 2000;
  ctl.reset();
  expect(el.scrollTop).toBe(1500);
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
});

test("scrolling back to the bottom by hand clears unread", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  ctl.contentAdded(2);
  el.userScroll(500);
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
});

test("resized while following: a shrunk view goes back to the latest line, instantly", () => {
  const { el, ctl } = mk();
  el.userScroll(500);
  el.clientHeight = 200; // the keyboard opens: no scroll event
  ctl.resized();
  expect(el.scrollTop).toBe(800);
  expect(el.calls.at(-1)?.behavior).toBe("instant");
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
});

test("resized while reading above: the view does not move, unread stays", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  ctl.contentAdded(3);
  el.clientHeight = 300;
  ctl.resized();
  expect(el.scrollTop).toBe(0);
  expect(ctl.state()).toEqual({ atBottom: false, unread: 3 });
});

test("resized so that the reader is now at the bottom: follows again, unread cleared", () => {
  const { el, ctl } = mk();
  el.userScroll(100);
  ctl.contentAdded(3);
  el.clientHeight = 900;
  const seen: boolean[] = [];
  ctl.subscribe((s) => seen.push(s.atBottom));
  ctl.resized();
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
  expect(seen).toEqual([false, true]);
});

test("a hidden list (no height) changes nothing on resize or scroll", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  ctl.contentAdded(2);
  el.clientHeight = 0;
  el.scrollHeight = 0;
  ctl.resized();
  el.userScroll(0);
  expect(ctl.state()).toEqual({ atBottom: false, unread: 2 });
});

test("scroll anchoring is off while following and back on while reading above", () => {
  const { el, ctl } = mk();
  el.userScroll(500);
  expect(el.style.overflowAnchor).toBe("none");
  el.userScroll(0);
  expect(el.style.overflowAnchor).toBe("");
  ctl.jumpToLatest();
  expect(el.style.overflowAnchor).toBe("none");
  el.userScroll(0);
  ctl.reset();
  expect(el.style.overflowAnchor).toBe("none");
});

test("reposition: content that grew below the reader stops following without scrolling, until they are back", () => {
  const { el, ctl } = mk();
  el.userScroll(500);
  const seen: boolean[] = [];
  ctl.subscribe((s) => seen.push(s.atBottom));
  const calls = el.calls.length;
  el.scrollHeight = 1800; // a block in the last row was unfolded: no scroll event
  ctl.reposition();
  expect(ctl.state()).toEqual({ atBottom: false, unread: 0 });
  expect(el.style.overflowAnchor).toBe("");
  ctl.contentAdded();
  expect(el.scrollTop).toBe(500);
  expect(ctl.state()).toEqual({ atBottom: false, unread: 1 });
  el.scrollHeight = 1000; // folded again
  ctl.reposition();
  expect(ctl.state()).toEqual({ atBottom: true, unread: 0 });
  expect(el.calls.length).toBe(calls);
  expect(seen).toEqual([true, false, false, true]);
});

test("reposition on a hidden list changes nothing", () => {
  const { el, ctl } = mk();
  el.userScroll(0);
  ctl.contentAdded(2);
  el.clientHeight = 0;
  el.scrollHeight = 0;
  ctl.reposition();
  expect(ctl.state()).toEqual({ atBottom: false, unread: 2 });
});

test("the jump button: hidden at the bottom, shown with a count when up", () => {
  const { el, ctl } = mk();
  const btn = {
    hidden: false,
    title: "",
    attrs: {} as Record<string, string>,
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    addEventListener(_t: "click", fn: () => void) {
      btn.click = fn;
    },
    click: () => {},
  };
  const badge = { hidden: true, textContent: "" };
  bindJumpButton(btn, badge, ctl, { toLatest: "Jump to latest", newCount: (n) => `${n} new` });
  el.userScroll(500);
  expect(btn.hidden).toBe(true);
  el.userScroll(0);
  expect(btn.hidden).toBe(false);
  expect(badge.hidden).toBe(true);
  expect(btn.title).toBe("Jump to latest");
  el.scrollHeight = 1100;
  ctl.contentAdded(3);
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe("3");
  expect(btn.title).toBe("3 new");
  expect(btn.attrs["aria-label"]).toBe("3 new");
  btn.click();
  expect(btn.hidden).toBe(true);
  expect(badge.hidden).toBe(true);
});

test("RTL: the button sits at the inline end and its count stays LTR", () => {
  expect(SHELL).toMatch(/\.jump\{[^}]*inset-inline-end:/);
  expect(SHELL).not.toMatch(/\.jump\{[^}]*(?<![-\w])(right|left):/);
  expect(SHELL).toMatch(/class="jump"[^>]*>/);
  expect(SHELL).toMatch(/class="jbadge" dir="ltr"/);
});
