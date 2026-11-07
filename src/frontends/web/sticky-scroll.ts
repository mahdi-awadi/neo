// Standard chat scrolling for every auto-scrolling list in the console (feed, thread pane).
// The list sticks to the bottom only while the reader is at the bottom. Reading higher up, new lines
// never move the view; they count as unread behind a "jump to latest" button. Written against a minimal
// element shape so tests need no DOM.

/** How close to the bottom (px) still counts as "at the bottom". */
export const STICKY_THRESHOLD_PX = 40;

export interface ScrollEl {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  addEventListener(type: "scroll", fn: () => void): void;
  scrollTo(o: { top?: number; behavior?: "smooth" | "instant" }): void;
}
export interface StickyState {
  atBottom: boolean;
  unread: number;
}
export interface StickyOpts {
  /** Distance from the bottom (px) that still counts as the bottom. */
  threshold?: number;
  /** True when the user asked for less motion: a jump is then instant. */
  reducedMotion: () => boolean;
}
export interface StickyScroll {
  /** New content was added at the end: follow it when at the bottom, else count `n` unread. */
  contentAdded(n?: number): void;
  /** Run a DOM change that grows content above the viewport; the visible line stays where it is. */
  preserve(change: () => void): void;
  /** Smooth-scroll (instant on reduced motion) to the newest line; sticky again, unread cleared. */
  jumpToLatest(): void;
  /** A full re-render (opening a thread, a new filter): bottom, sticky, no unread. */
  reset(): void;
  state(): StickyState;
  /** Called after every change of the state. */
  subscribe(fn: (s: StickyState) => void): void;
}

export function createStickyScroll(el: ScrollEl, opts: StickyOpts): StickyScroll {
  const threshold = opts.threshold ?? STICKY_THRESHOLD_PX;
  const nearBottom = (): boolean => el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  let sticky = nearBottom();
  let unread = 0;
  let lastTop = el.scrollTop;
  const subs: Array<(s: StickyState) => void> = [];
  const state = (): StickyState => ({ atBottom: sticky, unread });
  const emit = (): void => subs.forEach((f) => f(state()));
  const toBottom = (behavior: "smooth" | "instant"): void => {
    el.scrollTo({ top: el.scrollHeight, behavior });
    lastTop = el.scrollTop;
  };
  el.addEventListener("scroll", () => {
    const top = el.scrollTop;
    const near = nearBottom();
    const before = state();
    if (near) {
      sticky = true;
      unread = 0;
    } else if (top < lastTop) {
      // Only an upward move leaves the bottom: a smooth jump passes through "far" going down.
      sticky = false;
    }
    lastTop = top;
    if (before.atBottom !== sticky || before.unread !== unread) emit();
  });
  return {
    contentAdded(n = 1) {
      if (sticky) toBottom("instant");
      else unread += n;
      emit();
    },
    preserve(change) {
      const h = el.scrollHeight;
      change();
      if (sticky) toBottom("instant");
      else {
        el.scrollTop += el.scrollHeight - h;
        lastTop = el.scrollTop;
      }
      emit();
    },
    jumpToLatest() {
      sticky = true;
      unread = 0;
      toBottom(opts.reducedMotion() ? "instant" : "smooth");
      emit();
    },
    reset() {
      sticky = true;
      unread = 0;
      toBottom("instant");
      emit();
    },
    state,
    subscribe(fn) {
      subs.push(fn);
      fn(state());
    },
  };
}

export interface JumpButton {
  hidden: boolean | string;
  title: string;
  setAttribute(name: string, value: string): void;
  addEventListener(type: "click", fn: () => void): void;
}
export interface JumpBadge {
  hidden: boolean | string;
  textContent: string | null;
}
/** Wire the floating button: shown only while not at the bottom, a badge with the unread count. */
export function bindJumpButton(
  btn: JumpButton,
  badge: JumpBadge,
  ctl: StickyScroll,
  text: { toLatest: string; newCount: (n: number) => string },
): void {
  btn.addEventListener("click", () => ctl.jumpToLatest());
  ctl.subscribe((s) => {
    btn.hidden = s.atBottom;
    badge.hidden = s.unread === 0;
    badge.textContent = s.unread === 0 ? "" : String(s.unread);
    const label = s.unread === 0 ? text.toLatest : text.newCount(s.unread);
    btn.title = label;
    btn.setAttribute("aria-label", label);
  });
}
