/// <reference lib="dom" />
// The operator console (browser). Bundled by Bun.build at daemon start and served as /app.js; the
// page shell is ./index.html. Every user-facing string comes from ./locales/<lang>/console.json
// through i18next (./i18n.ts) — `t()` for markup (interpolated values escaped), `tx()` for plain text.
// Live data: /api/state (polled), /stream (SSE, the bounded feed window — ADR-0014), and the paged
// history endpoints (/api/threads, /api/threads/:id, /api/search — ADR-0017).
import { consoleFragment, formattedMessage } from "./console-fragment";
import { inboxView } from "./inbox-view";
import { mountSupport } from "./support-view";
import { element, fileLabel, ltrNode, snippetNode } from "./console-nodes";
import { formatStamp, stampHtml, stampParts } from "./time-format";
import { initConsoleI18n } from "./i18n-core";
import { isLang } from "./langs";
import { scorecardHtml } from "./scorecard-render";
import { takeShare } from "./share";
import { CSRF, post, mainInput, attachComposer, type ComposerView } from "./composer";
import { INSTALL_DISMISSED_KEY, installMode, isIos } from "./pwa";
import { CONFIRM_WINDOW_MS, armedFor, confirmTap } from "./confirm";
import { stopLabel } from "./stop-label";
import { type DetailView, backAction, enterAction, popDetail, staleOnLoad } from "./nav";
import { createCodeEnhancer, FOLD_EVENT } from "./code-blocks";
import { linkMdPaths, mdFileHref } from "./md-links";
import { keyboardInset } from "./viewport";
import { type Attachment, formatSize } from "./attachments";
import { clearBox, fitBox } from "./compose-box";
import { linesHtml } from "./text-lines";
import { buildLabel } from "./build-label";
import { bindJumpButton, createStickyScroll } from "./sticky-scroll";
import { runAct, type ActResult } from "./act";
import { resultLine, type ResultText } from "../../engine/card-text";
import type { PlanCardView } from "../../engine/needs-you-detail";
import { answerFactOf, cardEffects, escalationState, requestFailure, whoLineHtml, type Failure } from "./card-ui";
import { mountHistory, numericDate, type Fmt } from "./history";
import { sizeChipHtml, sizeRowHtml } from "./todo-size";
import { limitPillsHtml, paceFooter, spendCardsHtml } from "./usage-render";
import { environmentsHtml, hostsHtml } from "./deploy-render";
import { catalogBlockHtml, changesetSheetHtml, changesetsPanelHtml, matrixHtml } from "./changeset-render";
import { depSheetHtml, engineCardHtml, engineTitleHtml, prBlockHtml, todoPrHtml } from "./pr-render";
import { THREAD_ORIGINS } from "../../engine/thread-origins";
import { CODED_FACTS } from "../../engine/attention-facts";

/** The project kill button's icon: an inline SVG, so it never depends on a font having "✕". */
const KILL_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

// Included in this module before the common browser code (ADR-0023).
declare const NEO_CONSOLE_RESOURCES: Parameters<typeof initConsoleI18n>[1];
const root = document.documentElement;
const i18n = initConsoleI18n(isLang(root.lang) ? root.lang : "en", NEO_CONSOLE_RESOURCES);
type Vars = Record<string, string | number>;
/** Markup text: interpolated values are HTML-escaped. */
const t = (key: string, vars?: Vars): string => i18n.t(key, vars ?? {});
/** Plain text (textContent, title, placeholder, dialogs): the DOM does not parse it, so no escaping. */
const tx = (key: string, vars?: Vars): string => i18n.t(key, { ...vars, interpolation: { escapeValue: false } });
/** Syntax colours (lazy, visible blocks only), copy buttons and folding of long blocks for the
 *  server-rendered code blocks (ADR-0025). */
const code = createCodeEnhancer((key, vars) => tx(key, vars));
/** Every rendered row, thread and card: code blocks, then Markdown file links (ADR-0046). */
const enhanceCode = (root: HTMLElement): void => {
  code.enhance(root);
  linkMdPaths(root, tx("files.download"));
};

const FEED_WINDOW = Number(root.dataset.feedWindow) || 500;
/** The most rows the feed ever holds: above the window only while trimming would move a reader (ADR-0014). */
const FEED_HARD_CAP = 2 * FEED_WINDOW;
// Enough recent events for the initial view. Earlier text loads without holding up live replies.
const FIRST_FEED_ROWS = 12;
const HISTORY_FRAME_MS = 6; // On fast links, leave time for layout and input within each frame.
const POLL_MS = 15000;
/** How long a toast stays (ADR-0065). */
const TOAST_MS = 4000;
const $ = (id: string): HTMLElement => document.getElementById(id)!;
const val = (id: string): string => ($(id) as HTMLInputElement).value;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
let S: Any = { projects: [], sdk: { provider: "subscription", label: "", choices: [] }, usage: null, loops: [], recent: [], repos: [], todos: [], waiting: [] };

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
/** A ref, path, time or id inside text: an isolated left-to-right run, so it never flips in Arabic. */
function ltr(s: unknown): string {
  return `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`;
}
/** A value of unknown direction (a project name, an age) inside a line of the other script: isolated,
 *  so the bidi algorithm never reorders it with its neighbours. */
function iso(s: unknown): string {
  return `<bdi>${esc(s)}</bdi>`;
}
/** The page's helpers as one object, for the pure render modules (History, the size marks). */
const FMT: Fmt = { esc, ltr, iso, t, tx, date: numericDate };
/** The operator's catalogue (for the engine cards, which rebuild their lines per language). */
const catalogue = (): Record<string, unknown> => i18n.getResourceBundle(i18n.language, "console") as Record<string, unknown>;
/** A decision's question: an engine card's title in the operator's language, else the stored text. */
const questionHtml = (d: Any): string => engineTitleHtml(d.spec, catalogue(), FMT) ?? iso(d.question);
/** A session problem (a console tab left open across an upgrade or a new login): the toast fades, so the way out stays
 *  on the page as an alert with its one button (ADR-0102, Review focus 1). One bar at a time. */
function sessionBar(f: Failure): void {
  document.getElementById("sessbar")?.remove();
  const bar = document.createElement("div");
  bar.id = "sessbar";
  bar.className = "sessbar";
  bar.setAttribute("role", "alert");
  const msg = document.createElement("span");
  msg.setAttribute("dir", "auto");
  msg.textContent = f.text;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "run";
  b.textContent = f.button;
  b.onclick = () => location.reload();
  bar.append(msg, b);
  document.body.appendChild(bar);
}
/** The card subject an action names (spec §3.2): the key `card` events and `data-subject` elements use. */
function subjectOf(a: Record<string, unknown>): string {
  switch (a.kind) {
    case "plan": return `plan:${a.id}`;
    case "attention": return `att:${a.id}`;
    case "inbox": return `inbox:${a.id}`;
    case "tool": return `tool:${a.toolUseId}`;
    default: return `dec:${a.id}`;
  }
}
function subjectEls(subject: string): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-subject]")].filter((el) => el.dataset.subject === subject);
}
/** Every element of a card takes its new stamp (a button reads it at the press). */
function applyStamp(subject: string, stamp: string): void {
  // The inbox replaces the draft and its version together after a successful read.
  if (subject.startsWith("inbox:")) return;
  for (const el of subjectEls(subject)) if (el.dataset.stamp !== undefined || el.tagName === "BUTTON") el.dataset.stamp = stamp;
}
/** One card button (ADR-0102): the action goes to the one route, `POST /api/card-action`, and the reply is worded from
 *  the result: the engine module's own line when it has one, else the catalogue's words for its code. A refusal of the
 *  session itself (CSRF, sign-in) is said in words and gets a button, never a bare "failed". */
function cardAct(btn: Element | null, action: Record<string, unknown>, okText?: string): Promise<ActResult> {
  return runAct(btn as HTMLButtonElement | null, async () => {
    const res = await post("/api/card-action", action);
    const data: unknown = await res.json().catch(() => null);
    const failure = requestFailure(res.status, data, tx);
    if (failure) {
      sessionBar(failure);
      return new Response(JSON.stringify({ ok: false, text: failure.text }), { status: res.status });
    }
    const r = data !== null && typeof data === "object" ? (data as Any) : undefined;
    // The result carries the stamp the card has now: every button of it takes it at once (the stream's echo agrees).
    if (typeof r?.stamp === "string") applyStamp(subjectOf(action), r.stamp);
    const text = r && typeof r.code === "string" ? resultLine(r as unknown as ResultText, tx, { stacked: true }) : undefined;
    return new Response(JSON.stringify(r ? { ...r, ...(text ? { text } : {}) } : data), { status: res.status });
  }, {
    toast: (text, ok) => toast(ok && okText ? okText : text, ok),
    fallback: (ok) => tx(ok ? "toast.done" : "toast.failed"),
  });
}
/** A toast (ADR-0065): one short line in the polite live region, gone after a few seconds. The text is
 *  set as text, never HTML; `dir="auto"` keeps ids and numbers in their own direction. */
function toast(text: string, ok: boolean): void {
  const box = $("toasts");
  const el = document.createElement("div");
  el.className = "toast" + (ok ? "" : " bad");
  el.setAttribute("dir", "auto");
  el.textContent = text;
  box.appendChild(el);
  while (box.children.length > 3) box.firstElementChild?.remove();
  // Re-shown each time, so it is the newest top-layer element — above an open sheet.
  if (box.matches(":popover-open")) box.hidePopover();
  box.showPopover();
  setTimeout(() => {
    el.remove();
    if (!box.children.length && box.matches(":popover-open")) box.hidePopover();
  }, TOAST_MS);
}
/** Every console button's action (ADR-0065): busy while it runs, then a toast with the engine's reply.
 *  `okText`: the console's own words for a success (a pin), instead of the engine's English reply.
 *  `words`: the console's own words for any reply, from its body (the History tab's ref or reason code). */
function act(btn: Element | null, path: string, body: unknown, okText?: string, words?: (ok: boolean, text: string, data: unknown) => string): Promise<ActResult> {
  const send = (): Promise<Response> => post(path, body); // the one POST of every act()
  return runAct(btn as HTMLButtonElement | null, async () => {
    const res = await send();
    // A session refusal (stale CSRF, ended sign-in) is said in words with a button, as on a card, never a bare "csrf".
    const failure = requestFailure(res.status, await res.clone().json().catch(() => null), tx);
    if (!failure) return res;
    sessionBar(failure);
    return new Response(JSON.stringify({ ok: false, text: failure.text }), { status: res.status });
  }, {
    toast: (text, ok, data) => toast(words ? words(ok, text, data) : ok && okText ? okText : text, ok),
    fallback: (ok) => tx(ok ? "toast.done" : "toast.failed"),
  });
}
function fmt(n: number): string {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return "" + Math.round(n);
}
function age(ms: number): string {
  const s = Math.floor((ms || 0) / 1000);
  if (s < 60) return tx("age.s", { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return tx("age.m", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return tx("age.h", { n: h });
  return tx("age.d", { n: Math.floor(h / 24) });
}
/** Dates and times in the page's language, with Latin digits like every other number here. */
const LOCALE = `${root.lang}-u-nu-latn`;
function clock(at: number): string {
  return new Date(at).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
}
/** An item's time (operator, 2026-11-20): the time today, the date and time on an older day, the year too in another year. */
const stamp = (at: number): string => formatStamp(at, Date.now(), root.lang);
const stampOf = (at: number): string => stampHtml(at, Date.now(), root.lang, (when) => tx("time.at", { when }));
/** A resume time: the clock today, with the date when it is another day (a weekly limit, ADR-0047). */
function resumeAt(at: number): string {
  if (new Date(at).toDateString() === new Date().toDateString()) return clock(at);
  return new Date(at).toLocaleString(LOCALE, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The page shell's static text: every `data-i18n*` attribute is filled from the catalogue. */
function applyStatic(): void {
  document.title = tx("meta.title");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => (el.textContent = tx(el.dataset.i18n!)));
  document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]").forEach((el) => (el.placeholder = tx(el.dataset.i18nPlaceholder!)));
  document.querySelectorAll<HTMLElement>("[data-i18n-title]").forEach((el) => (el.title = tx(el.dataset.i18nTitle!)));
  document.querySelectorAll<HTMLElement>("[data-i18n-aria]").forEach((el) => el.setAttribute("aria-label", tx(el.dataset.i18nAria!)));
}

// One /api/state request at a time: a burst of 'projects' events coalesces into one follow-up load.
let stateLoad: Promise<void> | null = null;
let stateAgain = false;
function loadState(): Promise<void> {
  if (stateLoad) {
    stateAgain = true;
    return stateLoad;
  }
  stateLoad = fetch("/api/state?_=" + Date.now(), { cache: "no-store", signal: AbortSignal.timeout(POLL_MS) })
    .then((r) => r.json())
    .then((d) => {
      S = d;
      renderAll();
    })
    .catch(() => {})
    .then(() => {
      loadPins();
      stateLoad = null;
      if (stateAgain) {
        stateAgain = false;
        void loadState();
      }
    });
  return stateLoad;
}
// Re-render a section only when its data changed — a rebuild wipes whatever the operator is typing in it.
const lastJson: Record<string, string> = {};
function changed(k: string, v: unknown): boolean {
  const j = JSON.stringify(v);
  if (lastJson[k] === j) return false;
  lastJson[k] = j;
  return true;
}
function renderAll(): void {
  renderRepos();
  if (changed("sdk", S.sdk)) renderSdk();
  if (changed("projects", S.projects)) renderProjects();
  if (changed("deploy", S.deploy ?? null)) renderDeploy();
  if (changed("build", S.build ?? null)) renderBuild();
  renderRunning(); // clock-dependent ages: always
  renderTodos(); // clock-dependent ("running 4m"): always
  if (changed("loops", S.loops)) renderLoops();
  if (Number.isFinite(S.reservePercent)) {
    $("reserve-form").hidden = false;
    if (!reserveEdited) reserveInput.value = String(S.reservePercent);
  }
  if (changed("usage", [S.usage, S.spend ?? null])) renderUsage();
  if (changed("recent", [S.recent, S.contextEvents])) renderRecent();
}

let repoRead = 0;
function renderRepos(): void {
  const sel = $("repo") as HTMLSelectElement;
  repoRead++;
  if (!changed("repos", S.repos)) return;
  const cur = sel.value;
  sel.replaceChildren();
  const none = document.createElement("option");
  none.value = "";
  none.textContent = tx("newProject.pickRepo");
  sel.appendChild(none);
  S.repos.forEach((r: string) => {
    const o = document.createElement("option");
    o.value = r;
    o.textContent = r.split("/").pop()!;
    sel.appendChild(o);
  });
  if (cur && S.repos.includes(cur)) sel.value = cur;
}

function renderSdk(): void {
  lastJson.sdk = JSON.stringify(S.sdk); // a direct repaint records what it drew, so a later poll compares to it
  const sdk = S.sdk || { provider: "subscription", choices: [] };
  const codex = sdk.provider === "codex";
  const api = sdk.claudeBilling === "api" && !codex;
  $("sdk-label").textContent = tx(codex ? "sdk.codex" : api ? "sdk.claudeApi" : "sdk.claude");
  const pending = Array.isArray(sdk.switching) ? sdk.switching : [];
  $("sdk-foot").textContent = pending.length
    ? tx("sdk.switching", { count: pending.length })
    : tx(codex ? "sdk.codexFoot" : api ? "sdk.claudeApiFoot" : "sdk.claudeFoot");
  $("sdk-foot").title = pending.map((entry: Any) => `${entry.name}: ${entry.blocked ? tx("sdk.switchBlocked") : tx("sdk.switchDraining")}`).join("\n");
  const box = $("sdkbox");
  box.replaceChildren();
  const choices =
    sdk.choices && sdk.choices.length
      ? sdk.choices
      : [
          { provider: "subscription", label: tx("sdk.claudeLabel"), active: !codex },
          { provider: "codex", label: tx("sdk.codexLabel"), active: codex },
        ];
  const seg = document.createElement("div");
  seg.className = "seg";
  choices.forEach((c: Any) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = tx(c.provider === "codex" ? "sdk.codex" : c.provider === "claude-api" ? "sdk.claudeApi" : "sdk.claude");
    b.title = tx(c.provider === "codex" ? "sdk.codexLabel" : c.provider === "claude-api" ? "sdk.claudeApiLabel" : "sdk.claudeLabel");
    b.className = c.active ? "on" : "";
    b.onclick = () => setSdk(c.provider, b);
    seg.appendChild(b);
  });
  box.appendChild(seg);
}
function setSdk(provider: string, btn: Element): void {
  void act(btn, "/api/sdk", { provider }).then((r) => {
    const d = r.data as Any;
    if (!r.ok || !d?.sdk) return;
    S.sdk = d.sdk;
    renderSdk();
  });
}

// ctx% against the sweet spot (ADR-0021): the band colours the chip; the last reset rides along.
function ctxChip(p: Any): string {
  if (p.ctxPct == null && !p.ctxSuspect && !p.lastReset) return "";
  const b = p.ctxBand || "healthy";
  const pct = p.ctxSuspect ? tx("ctx.chipSuspect") : p.ctxPct != null ? tx("ctx.chip", { pct: p.ctxPct }) : tx("ctx.chipNone");
  const text = pct + (p.lastReset ? " · " + tx("ctx.reset", { age: age(Date.now() - p.lastReset.at) }) : "");
  const verdict = p.lastReset ? p.lastReset.verdict + (p.lastReset.reason ? ` (${p.lastReset.reason})` : "") : "";
  const tip = tx(`ctx.band.${b}`) + (p.lastReset ? " — " + tx("ctx.lastReset", { verdict }) : "");
  return `<span class="ctx ${esc(b)}" title="${esc(tip)}">${esc(text)}</span>`;
}
/** Armed stop buttons by stop target → when armed (two-tap confirm, ./confirm.ts). A new run is not armed. */
const killArms = new Map<string, number>();
function renderProjects(): void {
  const box = $("projects");
  $("pcount").textContent = S.projects.length || "";
  if (!S.projects.length) {
    const empty = element("div", "empty", tx("projects.empty"));
    empty.append(element("br"), tx("projects.emptyHint"));
    box.replaceChildren(empty);
    $("who").textContent = tx("projects.noneActive");
    return;
  }
  box.replaceChildren();
  let active: Any = null;
  S.projects.forEach((p: Any) => {
    const d = document.createElement("div");
    d.className = "proj" + (p.active ? " on" : "");
    const busy = p.state === "working" || p.state === "quiet";
    d.replaceChildren(consoleFragment(`<span class="dot ${p.state === "wedged" ? "" : busy ? "running" : "idle"}"></span><div class="meta"><div class="nm">${esc(p.name)}${ctxChip(p)}</div><div class="fo">${ltr(p.folder)} · ${esc(p.line || p.state)}</div></div>`));
    d.onclick = () => {
      closeDrawer(false);
      setFilter(p.name);
      tab("activity");
      void post("/select", { id: p.id }).then(loadState);
    };
    const k = document.createElement("button");
    k.className = "kbtn";
    k.replaceChildren(consoleFragment(KILL_ICON));
    const target: string = p.stop.target;
    const label = tx(...stopLabel(p.stop, p.state));
    k.title = label;
    k.setAttribute("aria-label", label);
    // Two taps on every pointer (a destructive action; on a phone the button sits next to the row's own
    // tap target). The arm lives in killArms, so a re-render inside the window keeps it.
    const disarm = (): void => {
      killArms.delete(target);
      k.classList.remove("arm");
      k.replaceChildren(consoleFragment(KILL_ICON));
      k.setAttribute("aria-label", label);
    };
    const armed = (at: number): void => {
      k.classList.add("arm");
      const question = tx("projects.killConfirm", { label });
      k.textContent = question;
      k.setAttribute("aria-label", question);
      setTimeout(() => {
        if (killArms.get(target) !== at) return; // fired or re-armed since
        disarm();
      }, Math.max(0, at + CONFIRM_WINDOW_MS - Date.now()));
    };
    const live = armedFor(killArms, target, Date.now());
    if (live !== undefined) armed(live);
    k.onclick = (ev) => {
      ev.stopPropagation();
      const now = Date.now();
      const tap = confirmTap(armedFor(killArms, target, now), now);
      if (tap === "arm") {
        killArms.set(target, now);
        armed(now);
      }
      if (tap !== "fire") return;
      disarm(); // a refused stop may leave the row as it was: no re-render would clear the question
      void act(k, "/kill", { id: p.id, target }, undefined, (ok, text, data) =>
        (data as { code?: unknown } | undefined)?.code === "target_changed" ? tx("projects.targetChanged") : text).then(loadState);
    };
    d.appendChild(k);
    box.appendChild(d);
    if (p.active) active = p;
  });
  $("who").textContent = active ? tx("projects.active", { name: active.name }) : tx("projects.openNoneActive", { count: S.projects.length });
}
/** A panel above the chat that collapses to one thin row (Pinned, Running now): a header with its title, count and arrow,
 *  then its list. The open or shut state lives in local storage under `key` (default open). A rebuild, by a tap or an
 *  auto-update, keeps the header's focus and the list's scroll position. */
function panelFrame(box: HTMLElement, p: { key: string; head: string; list: string; title: string; toggle: string; count: number }, render: () => void, fill: (list: HTMLElement) => void): void {
  const shut = localStorage.getItem(p.key) === "1";
  const focused = document.activeElement?.id === p.head;
  const top = document.getElementById(p.list)?.scrollTop ?? 0;
  box.classList.toggle("shut", shut);
  const head = element("button", "pinh");
  head.type = "button";
  head.id = p.head;
  head.title = p.toggle;
  head.setAttribute("aria-expanded", String(!shut));
  head.setAttribute("aria-controls", p.list);
  const count = element("span", "n");
  count.append(ltrNode(p.count));
  const arrow = element("span", "car", "▾");
  arrow.setAttribute("aria-hidden", "true");
  head.append(element("span", "", p.title), count, arrow);
  const list = element("div", "pinl");
  list.id = p.list;
  // Filled before it is attached: an empty list laid out for a moment would grow the feed below, move its
  // scroll position, and read as the reader scrolling up.
  fill(list);
  box.replaceChildren(head, list);
  head.onclick = () => {
    localStorage.setItem(p.key, shut ? "0" : "1");
    head.focus();
    render();
  };
  if (focused) head.focus();
  list.scrollTop = top;
}
/** "Running now" (ADR-0058): every running tool call, newest first, with Stop (confirmed) and
 *  Background. The command stays LTR in both languages. */
function renderRunning(): void {
  const el = $("runstrip");
  const R: Any[] = S.running || [];
  el.hidden = !R.length;
  if (!R.length) return el.replaceChildren();
  const now = Date.now();
  panelFrame(el, { key: "neo.running.shut", head: "runh", list: "runl", title: tx("tools.running"), toggle: tx("tools.toggle"), count: R.length }, renderRunning, (list) => {
    for (const c of R) {
      const row = document.createElement("div");
      row.className = "runrow";
      const source = element("span", "rp");
      source.append(element("bdi", "", c.name), " · ", String(c.tool), " · ", ltrNode(age(now - c.since)));
      const summary = element("span", "rc", c.summary);
      summary.title = c.summary;
      row.append(source, summary);
      const control = (action: "stop" | "background", btn: Element) => {
        void cardAct(btn, { kind: "tool", sessionId: c.session, toolUseId: c.toolUseId, action }).then((r) => {
          if (r.text) feedMsg("⋯ " + esc(r.text), "me", null);
          void loadState();
        });
      };
      if (c.provider === "claude") {
        const bg = document.createElement("button");
        bg.className = "chip";
        bg.textContent = tx("tools.background");
        bg.title = tx("tools.backgroundTitle");
        bg.onclick = () => control("background", bg);
        row.appendChild(bg);
      }
      const stop = document.createElement("button");
      stop.className = "chip no";
      stop.textContent = tx("tools.stop");
      stop.title = tx("tools.stopTitle");
      stop.onclick = () => {
        if (confirm(tx("tools.confirmStop", { cmd: c.summary, project: c.project }))) control("stop", stop);
      };
      row.appendChild(stop);
      list.appendChild(row);
    }
  });
}
/** The build label under the logo (ADR-0056): the running build from the boot record, LTR in both
 *  languages (the element carries dir="ltr"). Hidden when the boot recorded no commit. */
function renderBuild(): void {
  const el = $("ver");
  el.hidden = !S.build;
  if (!S.build) return;
  const { text, title, status } = buildLabel(tx, S.build, stamp);
  el.textContent = text;
  el.title = title;
  if (!status) return;
  // The version stays LTR (the element's dir); the status is its own span, read in the page's language.
  const mark = document.createElement("span");
  mark.className = "ver-latest ver-" + status.kind;
  mark.dir = "auto";
  mark.textContent = status.text;
  el.append(" ", mark);
}
/** Finished work that does not run (ADR-0054): a header chip, loud once it is older than the limit. */
function renderDeploy(): void {
  const el = $("deploy");
  const g = S.deploy;
  el.hidden = !g;
  if (!g) return;
  // The sign stays with its number (`+87`, never `87+` in RTL): one LTR isolate. ltr() escapes.
  el.replaceChildren(consoleFragment(tx("deploy.gap", { integration: ltr(g.integration), n: ltr("+" + g.commits), days: ltr(g.days) })));
  el.title = tx("deploy.title", { integration: g.integration, n: g.commits, days: g.days, running: g.running, branch: g.branch });
  el.className = "tchip " + (g.high ? "deploy-high" : "own-sweep");
}

function openProject(): void {
  if (($("repo") as HTMLSelectElement).disabled) return;
  const folder = val("repo");
  const task = val("task").trim();
  if (!folder || !task) {
    alert(tx("newProject.missing"));
    return;
  }
  void act($("open-project"), "/api/open", { folder, task }).then((r) => {
    if (!r.ok) return;
    closeDrawer(false);
    clearBox($("task") as HTMLTextAreaElement);
    tab("activity");
    setTimeout(loadState, 500);
  });
}

function renderLoops(): void {
  const v = $("vloops");
  v.replaceChildren();
  const form = document.createElement("div");
  form.className = "card";
  const ph = (key: string) => esc(tx(key));
  form.replaceChildren(consoleFragment(`<h3>${t("loops.newTitle")}</h3>` +
    `<input id="lc-name" placeholder="${ph("loops.name")}" class="lci">` +
    `<input id="lc-sum" placeholder="${ph("loops.summary")}" class="lci">` +
    `<input id="lc-folder" placeholder="${ph("loops.folder")}" class="lci">` +
    `<textarea id="lc-prompt" class="itx" dir="auto" data-compose="text" placeholder="${ph("loops.prompt")}"></textarea>` +
    `<select id="lc-gk" class="lci"><option value="command">${t("loops.goalCommand")}</option><option value="judge">${t("loops.goalJudge")}</option></select>` +
    `<input id="lc-gv" placeholder="${ph("loops.goalValue")}" class="lci">` +
    `<select id="lc-tk" class="lci"><option value="manual">${t("loops.triggerManual")}</option><option value="interval">${t("loops.triggerInterval")}</option><option value="cron">${t("loops.triggerCron")}</option><option value="at">${t("loops.triggerAt")}</option></select>` +
    `<input id="lc-tv" placeholder="${ph("loops.triggerValue")}" class="lci">` +
    `<label class="ls">${t("loops.atTime")}</label><input id="lc-at" type="datetime-local" dir="ltr" class="lci">` +
    `<input id="lc-gate" dir="ltr" placeholder="${ph("loops.gate")}" class="lci">` +
    `<input id="lc-mi" type="number" value="3" placeholder="${ph("loops.maxIterations")}" class="lci">` +
    `<input id="lc-bud" type="number" placeholder="${ph("loops.budget")}" class="lci">` +
    `<input id="lc-df" type="number" min="0" dir="ltr" placeholder="${ph("loops.dailyFires")}" class="lci">` +
    `<input id="lc-dt" type="number" min="0" dir="ltr" placeholder="${ph("loops.dailyTokens")}" class="lci">` +
    `<input id="lc-mt" type="number" min="0" dir="ltr" placeholder="${ph("loops.maxTokens")}" class="lci">` +
    `<label class="ls"><input id="lc-obs" type="checkbox"${S.loopsObserveDefault === false ? "" : " checked"}> ${t("loops.observe")}</label>` +
    `<label class="ls"><input id="lc-pre" type="checkbox"> ${t("loops.preamble")}</label>` +
    `<button class="btn" data-act="create-loop">${t("loops.create")}</button>` +
    `<div id="lc-err" class="ls" style="color:var(--danger)"></div>`));
  v.appendChild(form);
  const card = document.createElement("div");
  card.className = "card";
  card.append(element("h3", "", tx("loops.title")));
  if (!S.loops.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = tx("loops.none");
    card.appendChild(e);
  }
  S.loops.forEach((l: Any) => {
    const row = document.createElement("div");
    row.className = "lrow";
    const badge = " · " + tx(l.custom ? "loops.custom" : "loops.builtin");
    const fire = l.lastFire
      ? `<div class="ls">${tx("loops.lastFire", { at: ltr(stamp(l.lastFire.at)), outcome: iso(tx(`loops.fire.${l.lastFire.outcome}`, { defaultValue: String(l.lastFire.outcome) })), tokens: ltr(l.lastFire.tokens) })}</div>`
      : "";
    row.replaceChildren(consoleFragment(`<div class="lm"><div class="lt">${esc(l.name)}</div><div class="ls">${esc(l.summary)} · ${esc(l.triggerDesc || "")}${esc(badge)}</div>${fire}</div>`));
    const chip = (key: string): void => {
      const c = document.createElement("span");
      c.className = "chip";
      c.textContent = tx(key);
      row.appendChild(c);
    };
    if (l.observe) chip("loops.chipObserve");
    if (l.scriptOnly) chip("loops.chipScriptOnly");
    if (l.observe) {
      const live = document.createElement("button");
      live.className = "chip ok";
      live.textContent = tx("loops.goLive");
      live.onclick = () => void act(live, "/api/loop/observe", { name: l.name, on: false }).then(loadState);
      row.appendChild(live);
    }
    const run = document.createElement("button");
    run.className = "run";
    run.textContent = tx("loops.run");
    run.onclick = () => void act(run, "/api/loop", { name: l.name }).then((r) => r.ok && tab("activity"));
    row.appendChild(run);
    if (l.scheduled) {
      const tg = document.createElement("button");
      tg.className = "chip" + (l.enabled ? " ok" : "");
      tg.textContent = tx(l.enabled ? "loops.on" : "loops.off");
      tg.onclick = () => void act(tg, "/api/loop/enable", { name: l.name, on: !l.enabled }).then(loadState);
      row.appendChild(tg);
    }
    if (l.custom) {
      const del = document.createElement("button");
      del.className = "chip no";
      del.textContent = tx("loops.delete");
      del.onclick = () => {
        if (confirm(tx("loops.confirmDelete", { name: l.name }))) void act(del, "/api/loop/delete", { name: l.name }).then(loadState);
      };
      row.appendChild(del);
    }
    card.appendChild(row);
  });
  v.appendChild(card);
}
function submitLoop(btn: Element | null): void {
  const body: Any = {
    name: val("lc-name"),
    summary: val("lc-sum"),
    folder: val("lc-folder"),
    prompt: val("lc-prompt"),
    triggerKind: val("lc-tk"),
    maxIterations: Number(val("lc-mi")) || 1,
    observe: ($("lc-obs") as HTMLInputElement).checked,
    preamble: ($("lc-pre") as HTMLInputElement).checked,
  };
  const gate = val("lc-gate").trim();
  if (gate) body.gateCommand = gate;
  // A gated loop may have no goal at all (a script-only loop); otherwise the goal is as before.
  if (val("lc-gv").trim() || !gate) {
    body.goalKind = val("lc-gk");
    if (body.goalKind === "command") body.goalCommand = val("lc-gv");
    else body.goalCriteria = val("lc-gv");
  }
  if (body.triggerKind === "at") {
    const when = new Date(val("lc-at"));
    if (!Number.isNaN(when.getTime())) body.atTime = when.toISOString();
  }
  for (const [id, key] of [["lc-df", "dailyFires"], ["lc-dt", "dailyTokens"], ["lc-mt", "maxTokens"]] as const) {
    const n = val(id);
    if (n) body[key] = Number(n);
  }
  if (body.triggerKind === "interval") body.intervalMinutes = Number(val("lc-tv")) || 0;
  if (body.triggerKind === "cron") body.cronExpr = val("lc-tv");
  const bud = val("lc-bud");
  if (bud) body.budgetUsd = Number(bud);
  void act(btn, "/api/loop/create", body).then((r) => {
    if (r.ok) void loadState();
    else $("lc-err").textContent = r.text || tx("loops.invalid");
  });
}

const reserveInput = $("reserve-percent") as HTMLInputElement;
let reserveEdited = false;
reserveInput.oninput = () => { reserveEdited = true; };
($("reserve-form") as HTMLFormElement).onsubmit = async (ev) => {
  ev.preventDefault();
  const percent = reserveInput.valueAsNumber;
  const result = await act($("reserve-save"), "/api/usage/reserve", { percent }, tx("usage.reserveSaved"));
  if (result.ok) {
    if (reserveInput.valueAsNumber === percent) reserveEdited = false;
    await loadState();
  }
};

function renderUsage(): void {
  const v = $("usage-details");
  const u = S.usage;
  let h = spendCardsHtml(S.spend, u?.rateLimits ?? [], FMT, fmt, root.lang);
  $("ftl").textContent = paceFooter(S.spend, FMT) || tx("usage.title");
  if (!u) {
    v.replaceChildren(consoleFragment(h + `<div class="card"><h3>${t("usage.title")}</h3><div class="empty">${t("usage.unavailable")}</div></div>`));
    return;
  }
  h += `<div class="card"><h3>${t("usage.limits")}</h3>`;
  h += limitPillsHtml(u.rateLimits ?? [], u.computedAt, S.spend?.observed?.maxAgeMs, FMT, root.lang);
  if (u.turnCount === null) h += `<div class="ls">${t("usage.readingTranscripts")}</div>`;
  const w = u.perWindow || {};
  const mx = Math.max(1, (w.weekly && w.weekly.consumedTokens) || 1);
  if (u.turnCount) {
    h += `<div class="ls">${t("usage.transcripts")}</div>`;
    for (const [key, win] of [["usage.hourly", w.hourly], ["usage.daily", w.daily], ["usage.weekly", w.weekly]]) {
      const c = win?.consumedTokens;
      if (!Number.isFinite(c)) continue;
      h += `<div class="gauge"><div class="glabel"><span>${t(key)}</span><b>${tx("usage.tokens", { n: ltr(fmt(c)) })}</b></div><div class="gbar"><div class="gfill" style="width:${Math.min(100, Math.round((c / mx) * 100))}%"></div></div></div>`;
    }
  }
  if (u.weeklyResetAt) h += `<div class="ls" style="margin-top:8px">${tx("usage.weeklyResets", { when: ltr(new Date(u.weeklyResetAt).toLocaleString(LOCALE)) })}</div>`;
  v.replaceChildren(consoleFragment(h + "</div>"));
}

// Queue — per-project todo queues (ADR-0008): running first, then each queue in order.
function todoAct(action: string, arg: number | string, btn: Element | null): Promise<ActResult> {
  const b: Any = { action };
  if (typeof arg === "number") b.id = arg;
  else b.project = arg;
  return act(btn, "/api/todo", b).then((r) => {
    void loadState();
    return r;
  });
}
/** A question the operator may close without answering (order #1436): an ordinary question or an alert. An approval
 *  (allow) and a plan card have their own buttons; a parked todo resumes by itself. */
function canDismissWaiting(i: Any): boolean {
  return i.kind === "decision" && i.dismissable === true && (i.next === "answer" || i.next === "judge" || i.next === "acknowledge");
}
/** Close a question without answering it: the engine's one card-action path, then the lists reload. Asks first. */
function dismissDecision(id: string, btn: Element | null, done: () => void): void {
  if (!confirm(tx("waiting.dismissConfirm"))) return;
  void cardAct(btn, { kind: "decision", id, answer: { dismiss: true } }, tx("waiting.dismissed")).then((r) => {
    if (r.ok) done();
    else loadPins();
  });
}
/** A waiting row's button label (`pins.action.*`), by what the item needs next. It only opens the item: nothing
 *  is approved or dropped from the row. */
const WAITING_OPEN: Record<string, string> = { approve: "review", acknowledge: "acknowledge", allow: "open", answer: "answer", judge: "answer" };
function renderTodos(): void {
  const v = $("vtodos");
  const T: Any[] = S.todos || [];
  const q = T.filter((x) => x.status === "queued").length;
  const bd = $("tbadge");
  bd.textContent = q ? " " + q : "";
  bd.className = "ibadge" + (q ? " on" : "");
  // What holds work back, with who owes it (ADR-0054). Parked todos show in their queue below.
  const W: Any[] = (S.waiting || []).filter((i: Any) => i.kind !== "parked_todo");
  const waitingCard = W.length
    ? `<div class="card"><h3>${t("waiting.title")} ${ltr(W.length)}</h3>` +
      W.map(
        (i) =>
          `<div class="rrow"><div style="flex:1 1 100%;min-width:0"><div class="tw">${waitingLine(i)}</div>` +
          `<div class="tm">${ltr("#" + String(i.id).slice(0, 8))}${i.project ? " · " + iso(i.project) : ""} · ${t("waiting.since", { age: age(Date.now() - i.since) })}</div></div>` +
          `<div class="acts">` +
          // The row may be the only way to the item: a card hidden from the strip still waits here.
          `<button type="button" class="pinact" data-act="project-next" data-ref="dec:${esc(i.id)}">${t(`pins.action.${WAITING_OPEN[i.next] ?? "open"}`)}</button>` +
          (canDismissWaiting(i) ? `<button type="button" class="pinact" data-act="dismiss-waiting" data-id="${esc(i.id)}" title="${esc(tx("waiting.dismissHint"))}">${t("waiting.dismiss")}</button>` : "") +
          `</div></div>`,
      ).join("") +
      `</div>`
    : "";
  if (!T.length) {
    v.replaceChildren(consoleFragment(waitingCard + `<div class="card"><h3>${t("queue.title")}</h3><div class="empty">${t("queue.empty")}</div></div>`));
    return;
  }
  v.replaceChildren(consoleFragment(waitingCard));
  const by: Record<string, Any[]> = {};
  const order: string[] = [];
  T.forEach((x) => {
    if (!by[x.project]) {
      by[x.project] = [];
      order.push(x.project);
    }
    by[x.project]!.push(x);
  });
  order.forEach((p) => {
    const card = document.createElement("div");
    card.className = "card";
    const paused = by[p]![0].paused;
    const h = document.createElement("h3");
    h.textContent = paused ? tx("queue.paused", { project: p, reason: paused }) : p;
    card.appendChild(h);
    const pr = document.createElement("button");
    pr.className = "chip";
    pr.textContent = tx(paused ? "queue.resume" : "queue.pause");
    pr.onclick = () => void todoAct(paused ? "resume" : "pause", p, pr);
    card.appendChild(pr);
    // Clear: every waiting (queued or retry) todo of the project, the same /todo clear the chat command runs.
    if (by[p]!.some((x) => x.status === "queued" || x.status === "retry")) {
      const cl = document.createElement("button");
      cl.className = "chip no";
      cl.textContent = tx("queue.clear");
      cl.onclick = () => {
        if (confirm(tx("queue.confirmClear", { project: p }))) void todoAct("clear", p, cl);
      };
      card.appendChild(cl);
    }
    // Main-lane rows first, then the project's side lanes (ADR-0057) under their own heading.
    const rows: Any[] = by[p]!;
    rows.sort((a, b) => Number(a.lane === "side") - Number(b.lane === "side"));
    rows.forEach((x, i) => {
      if (x.lane === "side" && (i === 0 || rows[i - 1].lane !== "side")) {
        const sh = document.createElement("h4");
        sh.textContent = tx("queue.sideLanes");
        card.appendChild(sh);
      }
      const row = document.createElement("div");
      row.className = "rrow";
      const kind = x.lane === "side" ? (x.customer ? tx("queue.customerKind", { kind: tx(`queue.kind.${x.kind}`) }) : tx(`queue.kind.${x.kind}`)) : "";
      const lead =
        x.lane === "side"
          ? x.status === "running"
            ? t("queue.sideRunning", { kind, age: age(Date.now() - (x.startedAt || x.createdAt)) })
            : x.status === "queued"
              ? t("queue.sideWaiting", { kind })
              : x.status === "retry"
                ? t("queue.retryWait", { n: x.attempts, age: age(Math.max(0, (x.retryAt || Date.now()) - Date.now())) })
                : x.status === "failed"
                  ? t("queue.failed")
                  : x.status === "awaiting-acceptance"
                    ? t("queue.awaitingAcceptance")
                    : t("queue.waiting", { id: (x.waitingOn || "").slice(0, 8) })
          : x.status === "running" && x.limitResumesAt
          ? tx("queue.limitWait", { time: ltr(resumeAt(x.limitResumesAt)) }) // ADR-0047: still running, waiting out a limit
          : x.status === "running" && x.apiResumesAt
          ? tx("queue.apiWait", { time: ltr(resumeAt(x.apiResumesAt)) }) // ADR-0060: an API error backoff
          : x.status === "running"
          ? t("queue.running", { age: age(Date.now() - (x.startedAt || x.createdAt)) })
          : x.status === "retry"
            ? t("queue.retryWait", { n: x.attempts, age: age(Math.max(0, (x.retryAt || Date.now()) - Date.now())) })
            : x.status === "failed"
              ? t("queue.failed")
              : x.status === "awaiting-acceptance"
                ? t("queue.awaitingAcceptance")
                : x.status === "waiting"
                  ? t("queue.waiting", { id: (x.waitingOn || "").slice(0, 8) })
                  : ltr(x.position + ".");
      // ADR-0059: the todo's summary. ADR-0065: the row is one tap target that opens the todo's detail.
      row.replaceChildren(consoleFragment(todoRowHtml(x, `<span>${lead}</span>`)));
      // ADR-0027: kept work — a failed todo or a waiting retry can be re-run (the same todo). ADR-0060: a run
      // held in an API wait resumes now (the same run, the brief re-sent once).
      const held = x.status === "running" && (x.limitResumesAt || x.apiResumesAt);
      if (x.status === "failed" || x.status === "retry" || held) {
        const r = document.createElement("button");
        r.className = "chip";
        r.textContent = tx(held ? "queue.resumeNow" : "queue.retry");
        r.onclick = () => void todoAct("retry", x.id, r);
        row.appendChild(r);
      }
      if (x.status === "queued" || x.status === "retry" || x.status === "waiting" || x.status === "failed") {
        if (x.status === "queued" && x.position > 1) {
          const up = document.createElement("button");
          up.className = "chip";
          up.textContent = "↑";
          up.title = tx("queue.moveUp");
          up.setAttribute("aria-label", tx("queue.moveUp"));
          up.onclick = () => void todoAct("up", x.id, up);
          row.appendChild(up);
        }
        const c = document.createElement("button");
        c.className = "chip no";
        c.textContent = tx("queue.cancel");
        c.onclick = () => {
          if (confirm(tx("queue.confirmCancel", { id: x.id }))) void todoAct("cancel", x.id, c);
        };
        row.appendChild(c);
      }
      card.appendChild(row);
    });
    v.appendChild(card);
  });
}

function renderRecent(): void {
  const v = $("vrecent");
  let h = `<div class="card"><h3>${t("recent.title")}</h3>`;
  if (!S.recent.length) h += `<div class="empty">${t("recent.empty")}</div>`;
  S.recent.forEach((o: Any) => {
    // `interrupted` (ADR-0054): a restart cut it off — not running, so never the ⏳ of pending work.
    const ic = o.status === "done" ? "✓" : o.status === "error" ? "✗" : o.status === "interrupted" || o.status === "stopped" ? "⊘" : "⏳";
    const tip = o.status === "interrupted" ? ` title="${esc(tx("recent.interrupted"))}"` : "";
    h += `<div class="rrow"><span${tip}>${ic}</span><div style="flex:1;min-width:0"><div>${esc(o.task)}</div><div class="rfo">${ltr(o.folder)}${o.status === "stopped" ? " · " + t("recent.stopped") : ""}</div></div></div>`;
  });
  v.replaceChildren(consoleFragment(h + "</div>" + renderContextEvents()));
}
// The context-reset timeline (ADR-0021): every handoff, clear, deferral and resume, with its reason.
const CTX_ICON: Record<string, string> = { handoff: "🔁", clear: "⚠️", deferred: "⏸", resumed: "▶", fresh: "🆕" };
function renderContextEvents(): string {
  const C: Any[] = S.contextEvents || [];
  let h = `<div class="card"><h3>${t("recent.ctxTitle")}</h3>`;
  if (!C.length) h += `<div class="empty">${t("recent.ctxEmpty")}</div>`;
  C.forEach((e) => {
    const verdict = tx(`recent.verdict.${e.verdict}`);
    const what = e.verdict === "resumed" ? verdict : tx("recent.at", { verdict, pct: Math.round(e.occupancy * 100) });
    const why = [e.reason, e.boundary].filter(Boolean).join(" · ");
    const out =
      e.verdict !== "resumed" || e.steps == null
        ? ""
        : e.success === true
          ? tx("recent.resumedClean", { steps: e.steps })
          : e.success === false
            ? tx("recent.slowResume", { steps: e.steps })
            : tx("recent.noEdit", { steps: e.steps });
    h += `<div class="rrow"><span>${CTX_ICON[e.verdict] || "·"}</span><div style="flex:1;min-width:0"><div>${esc(e.project)} · ${esc(what)}${why ? " · " + esc(why) : ""}${out ? " · " + esc(out) : ""}</div><div class="rfo">${t("recent.ago", { age: age(Date.now() - e.at) })}</div></div></div>`;
  });
  return h + "</div>";
}

// Inbox — customer messages the operator reviews (plain data, no AI until 'send to agent').
const renderInbox = inboxView($("vinbox"), $("ibadge"), tx);
const supportInbox = root.dataset.support === "1" ? mountSupport($("vinbox"), tx) : undefined;
let inboxRequest = 0;
async function loadInbox(): Promise<void> {
  const request = ++inboxRequest;
  try {
    const response = await fetch("/api/inbox?_=" + Date.now(), { cache: "no-store", signal: AbortSignal.timeout(POLL_MS) });
    if (request !== inboxRequest) return;
    if (response.status === 401 || response.status === 403) { renderInbox([]); return; }
    if (!response.ok) return;
    const data = await response.json();
    if (request === inboxRequest && Array.isArray(data?.items)) renderInbox(data.items);
  } catch { /* Keep unsaved work on a transient connection failure. */ }
}
/** The draft version the inbox card showed, to send with the press (a changed draft is refused, not sent). */
function inboxStampOf(id: string): { stamp?: string } {
  const stamp = document.getElementById("ir-" + id)?.dataset.stamp;
  return stamp ? { stamp } : {};
}
function dim(id: string, o: string): void {
  const row = document.getElementById("ir-" + id);
  if (row) row.style.opacity = o;
}
function inboxDraft(id: string, field: "instr" | "notes", btn: Element | null): void {
  const el = document.getElementById(`${field}-${id}`) as HTMLTextAreaElement | null;
  dim(id, "0.55");
  void cardAct(btn, { kind: "inbox", id, action: "draft", ...(el?.value.trim() ? { text: el.value.trim() } : {}), ...inboxStampOf(id) }).then(loadInbox);
  setTimeout(loadInbox, 800);
}
function sendReply(id: string, btn: Element | null): void {
  const el = document.getElementById("draft-" + id) as HTMLTextAreaElement | null;
  const reply = el ? el.value : "";
  if (!reply.trim()) return;
  // Send asks Allow or Deny on both surfaces (ADR-0102): the press itself is not a send.
  void cardAct(btn, { kind: "inbox", id, action: "send", text: reply.trim(), ...inboxStampOf(id) }).then(() => void loadInbox());
}
function deleteInbox(id: string): void {
  if (!confirm(tx("inbox.confirmDelete"))) return;
  dim(id, "0.4");
  void cardAct(null, { kind: "inbox", id, action: "delete", ...inboxStampOf(id) }).then(loadInbox);
}

// ── Phone and tablet layout (spec 2026-10-07, AC2–AC5) ──────────────────────────────────────────
const MEDIUM = matchMedia("(max-width:1024px)");
const NARROW = matchMedia("(max-width:768px)");
function reducedMotion(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}
/** Standard chat scrolling for one scroll area (sticky at the bottom, jump button, unread count): the one
 *  place the console follows new lines; the button is the `.jump` next to the area in its `.scrollbox`. */
function stickyList(area: HTMLElement) {
  const ctl = createStickyScroll(area, { reducedMotion });
  new ResizeObserver(() => ctl.resized()).observe(area);
  area.addEventListener(FOLD_EVENT, () => ctl.reposition());
  const btn = area.parentElement!.querySelector<HTMLButtonElement>(".jump")!;
  bindJumpButton(btn, btn.querySelector<HTMLElement>(".jbadge")!, ctl, {
    toLatest: tx("scroll.toLatest"),
    newCount: (count) => tx("scroll.newCount", { count }),
  });
  return ctl;
}
/** The sidebar as a drawer on medium and narrow screens: closed it is off-canvas and inert (no focus,
 *  no screen reader); the menu button's aria-expanded and label follow the state. */
function setDrawer(open: boolean, moveFocus: boolean): void {
  const app = document.querySelector(".app")!;
  const was = app.classList.contains("drawer-open");
  app.classList.toggle("drawer-open", open);
  const menu = $("menu");
  menu.setAttribute("aria-expanded", String(open));
  menu.setAttribute("aria-label", tx(open ? "nav.close" : "nav.menu"));
  menu.title = tx(open ? "nav.close" : "nav.menu");
  // While the drawer is open, the content behind the scrim is out of reach (Tab, screen readers).
  (document.querySelector("main") as HTMLElement).inert = open;
  // Focus inside a closing drawer goes to the menu button first, so it never drops to <body>.
  if (!open && MEDIUM.matches && $("side").contains(document.activeElement)) $("menu").focus();
  ($("side") as HTMLElement & { inert: boolean }).inert = MEDIUM.matches && !open;
  if (!moveFocus || was === open) return;
  if (open) $("side").querySelector<HTMLElement>("select,textarea,button,[tabindex]")?.focus();
  else $("menu").focus();
}
function closeDrawer(moveFocus = true): void {
  setDrawer(false, moveFocus);
}
/** Narrow master–detail (AC4): opening a thread or a project shows its pane full width. On a narrow
 *  screen the step is a history entry, so the browser's back (Android's back button) returns to the list. */
function enterDetail(view: DetailView): void {
  $(view).classList.add("detail");
  const act = enterAction(history.state, view, NARROW.matches); // ./nav.ts: push, replace or nothing
  if (act === "push") history.pushState({ detail: view }, "");
  else if (act === "replace") history.replaceState({ detail: view }, "");
}
function leaveDetail(): void {
  ["vthreads", "vprojects"].forEach((id) => $(id).classList.remove("detail"));
}
/** The master–detail view on screen (Threads or Projects), or null. */
function detailView(): DetailView | null {
  return (["vthreads", "vprojects"] as const).find((id) => $(id).classList.contains("on")) ?? null;
}
function back(): void {
  const action = backAction(history.state, detailView());
  if (action === "history") return history.back(); // popstate leaves the detail view
  if (action === "local-clear") history.replaceState(null, "");
  leaveDetail();
}
/** The app height follows the visual viewport, so the composer stays above the on-screen keyboard (AC5).
 *  At most one write per animation frame; a browser without visualViewport keeps 100dvh. */
function fitViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  let queued = false;
  const fit = (): void => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      root.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
      // ADR-0071: on iOS the keyboard covers the layout's bottom; a bottom sheet is lifted by that much.
      root.style.setProperty("--kb", `${keyboardInset(window.innerHeight, vv)}px`);
    });
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

const VIEWS = ["activity", "threads", "projects", "history", "todos", "loops", "usage", "recent", "inbox"];
function tab(name: string): void {
  VIEWS.forEach((n) => {
    $("v" + n).classList.toggle("on", n === name);
    const b = document.querySelector(`.tab[data-v="${n}"]`);
    if (b) b.classList.toggle("on", n === name);
  });
  // On a narrow screen the tab row scrolls sideways: keep the active tab in view (AC3).
  document.querySelector(`.tab[data-v="${name}"]`)?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: reducedMotion() ? "instant" : "smooth" });
  if (name === "inbox") { void loadInbox(); void supportInbox?.(); }
  if (name === "threads") openThreads();
  if (name === "projects") loadProjects();
  if (name === "history") $("hq").focus({ preventScroll: true });
}

// ── Activity feed (ADR-0014: a bounded live window) ─────────────────────────────────────────────
type FeedNode = HTMLElement & { _kind?: string; _project?: string | null; _feedId?: number };
const feed = $("feed");
const ph = $("ph");
const fbar = $("fbar");
const feedNodes: FeedNode[] = [];
const feedScroll = stickyList(feed);
let filterProject: string | null = null; // null = show every project's activity
function nodeVisible(n: FeedNode): boolean {
  return filterProject === null || n._kind === "esc" || n._project === filterProject;
}
/** `reopen`: a full re-render (a new filter) goes to the bottom; a card that just left does not move the view. */
function refreshFeed(reopen: boolean): void {
  // The view reopens at the bottom: trim first, so no row is shown that the next push would remove.
  if (reopen) trimFeed(FEED_WINDOW);
  let any = false;
  for (const n of feedNodes) {
    if (!n.isConnected) continue;
    const v = nodeVisible(n);
    n.style.display = v ? "" : "none";
    if (v) any = true;
  }
  ph.style.display = any ? "none" : "";
  ph.textContent = filterProject ? tx("feed.emptyFor", { project: filterProject }) : tx("feed.placeholder");
  fbar.classList.toggle("on", filterProject !== null);
  if (filterProject !== null) {
    const clear = element("a", "", tx("feed.showAll"));
    clear.dataset.act = "clear-filter";
    fbar.replaceChildren(tx("feed.showing") + " ", element("b", "", filterProject), clear);
  }
  if (any && reopen) feedScroll.reset();
}
function setFilter(p: string): void {
  filterProject = p;
  refreshFeed(true);
}
function clearFilter(): void {
  if (filterProject === null) return; // nothing changes: the Activity tab must not move a reader
  filterProject = null;
  refreshFeed(true);
}
// O(1) for an in-order append (ADR-0014): style only the new row, and trim and scroll at most once per
// animation frame (scheduleTail). The oldest rows are trimmed to FEED_WINDOW only while following: above the
// bottom, removing them would move the text being read. FEED_HARD_CAP holds on every push (a long read, or a
// background browser tab with no frames). A pending escalation card is never dropped.
/** True only while earlier history is drawn: those rows are old, never "new". */
let replayingEarlier = false;
let tailQueued = false;
let tailAdded = 0;
function trimFeed(limit: number): void {
  let droppedVisible = false;
  while (feedNodes.length > limit) {
    const i = feedNodes.findIndex((o) => o._kind !== "esc");
    if (i < 0) break;
    const [o] = feedNodes.splice(i, 1);
    o!.remove();
    code.forget(o!);
    droppedVisible ||= nodeVisible(o!);
  }
  // Once per trim, not per row: a trim can drop a whole window.
  if (droppedVisible && !feedNodes.some(nodeVisible)) ph.style.display = "";
}
/** `added`: how many of the new rows count for a reader above the bottom. */
function scheduleTail(added = 1): void {
  tailAdded += added;
  if (tailQueued) return;
  tailQueued = true;
  requestAnimationFrame(() => {
    tailQueued = false;
    const n = tailAdded;
    tailAdded = 0;
    // Trim and follow in one task: the controller knows the new position before any scroll event.
    if (feedScroll.state().atBottom) trimFeed(FEED_WINDOW);
    feedScroll.contentAdded(n);
  });
}
function pushFeed(node: FeedNode, kind: string, project: string | null | undefined, id?: number): void {
  node._kind = kind;
  node._project = project || null;
  const v = nodeVisible(node);
  node.style.display = v ? "" : "none";
  if (v) ph.style.display = "none";
  // The replay, live replies and POST receipts can arrive out of order. An ordinary
  // append checks just the tail. Only cross rows that belong after the incoming one.
  node._feedId = id ?? feedNodes.at(-1)?._feedId ?? 0;
  let at = feedNodes.length;
  while (at && feedNodes[at - 1]!._feedId! > node._feedId) at--;
  feed.insertBefore(node, feedNodes[at] ?? null);
  feedNodes.splice(at, 0, node);
  trimFeed(FEED_HARD_CAP);
  if (v && !replayingEarlier && node.isConnected) scheduleTail();
  else if (feedNodes.length > FEED_WINDOW) scheduleTail(0);
}
/** A feed row. `html` is safe markup (escaped here, or rendered by the server); `tone` colours it. */
function feedMsg(html: string, kind: string, project: string | null | undefined, tone?: string, at: number = Date.now(), id?: number): HTMLElement {
  const d = document.createElement("div") as FeedNode;
  d.className = "row " + (kind === "me" ? "me" : "out") + (tone ? ` tone-${tone}` : "");
  d.replaceChildren(consoleFragment(html + stampOf(at)));
  enhanceCode(d);
  pushFeed(d, kind, project, id);
  return d;
}
// Uploads begin when the operator can see and manage the attached files.
function composerView(): ComposerView {
  const status = (a: Attachment) =>
    a.state === "uploading" ? tx("feed.attUploading", { pct: a.progress }) : a.state === "failed" ? tx("feed.attFailed") : "";
  const chip = (a: Attachment) =>
    `<div class="att ${a.state === "ready" ? "ok" : a.state === "failed" ? "err" : "up"}" role="listitem" data-id="${a.id}" style="--p:${a.progress}%">` +
    `<span class="an" title="${esc(a.name)}">${esc(a.name)}</span><span class="as">${iso(formatSize(a.size, LOCALE))}</span>` +
    `<span class="ast" role="status">${esc(status(a))}</span>` +
    (a.state === "failed" ? `<button type="button" class="aretry" data-act="retry">${t("feed.attRetry")}</button>` : "") +
    `<button type="button" class="ax" data-act="remove" aria-label="${t("feed.attRemove", { name: a.name })}">${KILL_ICON}</button><i class="abar"></i></div>`;
  return { status, tx, chips: all => consoleFragment(all.map(chip).join("")) };
}
/** The operator's own line in the feed or a thread: the text line by line, each line in its own
 *  direction (ADR-0033), then the names of the files it carried. */
function ownLine(text: string, names: string[]): string {
  return linesHtml(text) + (names.length ? `<span class="matt">📎 ${names.map((n) => `<bdi>${esc(n)}</bdi>`).join(", ")}</span>` : "");
}
/** An own line as a feed row's body: the › mark beside the text, never on a line of its own. */
function ownRow(html: string): string {
  return `<span class="mk">›</span><div class="tx">${html}</div>`;
}
// Login returns to / without a query string. Check the local inbox on every signed-in load.
async function reviewShare(): Promise<void> {
  const url = new URL(location.href);
  const outcome = url.searchParams.get("share");
  if (outcome !== null) {
    url.searchParams.delete("share");
    history.replaceState(history.state, "", url);
  }
  const failed = () => toast(tx("pwa.shareFailed"), false);
  if (outcome === "failed" || outcome === "unsupported") return failed();
  if (!("caches" in window)) {
    if (outcome === "1") failed();
    return;
  }
  try {
    const share = await takeShare(caches, Date.now());
    if (!share) {
      if (outcome === "1") failed();
      return;
    }
    const text = [...new Set([share.title, share.text, share.url].filter(Boolean))].join("\n");
    if (!text && !share.files.length) return failed();
    const dialog = $("share-review") as HTMLDialogElement;
    $("share-preview").textContent = [text, ...share.files.map(f => f.name)].filter(Boolean).join("\n");
    $("share-dismiss").onclick = () => dialog.close();
    $("share-add").onclick = () => {
      dialog.close();
      tab("activity");
      const input = $("msg") as HTMLTextAreaElement;
      input.value = [input.value, text].filter(Boolean).join("\n");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (share.files.length) mainComposer.add(share.files);
      input.focus();
    };
    dialog.onclose = () => {
      $("share-preview").textContent = "";
      $("share-add").onclick = null;
    };
    dialog.showModal();
  } catch {
    if (outcome === "1") failed();
  }
}

const main = mainInput();
const mainComposer = main.composer;

// ── Threads (ADR-0017): project rail · thread list · thread pane, paged from the ledger ─────────
const SINCE_MS: Record<string, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };
const TH = {
  project: "" as string,
  next: undefined as string | undefined,
  open: undefined as number | undefined,
  msgNext: undefined as number | undefined,
  paneSeq: 0,
  started: false,
  seq: 0,
};
const threadComposer = attachComposer({ form: "tform", box: "tformatts", note: "tformnote", input: "tmsg", file: "tfile", attach: "tattach", threadId: () => TH.open });
const threadInput = $("tmsg") as HTMLTextAreaElement;
// Memory only. The identity of a draft matters even if a later edit has identical text.
const drafts = new Map<number, { text: string }>();
threadInput.addEventListener("input", () => {
  if (TH.open === undefined) return;
  if (threadInput.value) drafts.set(TH.open, { text: threadInput.value });
  else drafts.delete(TH.open);
});
const threadScroll = stickyList($("tbody"));
function fillSelect(id: string, values: string[], keyOf: (v: string) => string): void {
  const sel = $(id) as HTMLSelectElement;
  sel.replaceChildren();
  values.forEach((v) => {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = tx(keyOf(v));
    sel.appendChild(o);
  });
}
function threadQuery(): URLSearchParams {
  const p = new URLSearchParams({ limit: "50" });
  if (TH.project) p.set("project", TH.project);
  if (val("tstate")) p.set("state", val("tstate"));
  if (val("torigin")) p.set("origin", val("torigin"));
  const since = SINCE_MS[val("tsince")];
  if (since) p.set("since", String(Date.now() - since));
  if (val("tq").trim()) p.set("q", val("tq").trim());
  return p;
}
function openThreads(): void {
  if (TH.started) return;
  TH.started = true;
  fillSelect("tstate", ["", "open", "waiting", "done", "failed"], (v) => `threads.state.${v || "all"}`);
  fillSelect("torigin", ["", ...THREAD_ORIGINS], (v) => `threads.origin.${v || "all"}`);
  fillSelect("tsince", ["", "day", "week", "month"], (v) => `threads.since.${v || "all"}`);
  ["tstate", "torigin", "tsince"].forEach((id) => ($(id).onchange = () => loadThreads(true)));
  $("tstate").addEventListener("change", loadThreadProjects); // the rail counts follow the state filter
  let timer: ReturnType<typeof setTimeout> | undefined;
  $("tq").oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => loadThreads(true), 300);
  };
  loadThreadProjects();
  loadThreads(true);
}
function loadThreadProjects(): void {
  void fetch("/api/thread-projects" + (val("tstate") ? `?state=${encodeURIComponent(val("tstate"))}` : ""), { cache: "no-store" })
    .then((r) => r.json())
    .then((d) => {
      const box = $("tprojects");
      const rows: Array<{ project: string; threads: number }> = d.rows || [];
      const item = (project: string, label: string, n?: number) => {
        const row = element("div", TH.project === project ? "tp on" : "tp");
        row.dataset.act = "thread-project";
        row.dataset.project = project;
        row.append(element("span", "", label));
        if (n !== undefined) {
          const count = element("span", "n");
          count.append(ltrNode(n));
          row.append(count);
        }
        return row;
      };
      box.replaceChildren(item("", tx("threads.allProjects")), ...rows.map(r => item(r.project, r.project, r.threads)));
    })
    .catch(() => {});
}
/** One waiting item (ADR-0054): who owes it and the next action. Ids stay left-to-right. */
function waitingLine(i: Any): string {
  const next =
    i.next === "resumes"
      ? tx("waiting.next.resumes", { on: ltr("#" + i.on) }) // ltr()/iso() output is already escaped
      : tx(`waiting.next.${i.next}`, { ask: iso(String(i.ask ?? "").replace(/\s+/g, " ").slice(0, 160)) }); // iso(): escaped, isolated
  return (
    `<span class="tchip own-${esc(i.owner)}">${t(`waiting.owner.${i.owner}`)}</span>` +
    (i.keep ? `<span class="tchip keep">${t("waiting.keep")}</span>` : "") +
    `<span class="wn" dir="auto">${next}</span>`
  );
}
function threadRowHtml(r: Any): string {
  const counts = r.messages === undefined ? "" : " · " + t("threads.counts", { messages: r.messages, decisions: r.openDecisions, todos: r.activeTodos });
  const W: Any[] = r.waiting || [];
  const waiting = W.length ? `<div class="tw">${waitingLine(W[0])}${W.length > 1 ? `<span>${t("waiting.more", { n: W.length - 1 })}</span>` : ""}</div>` : "";
  return (
    `<div class="tt"><span class="tchip st-${esc(r.state)}">${t(`threads.state.${r.state}`)}</span>${r.ref ? ltr(r.ref) : ""}<span class="ttl" dir="auto">${r.title ? esc(r.title) : t("threads.untitled")}</span></div>` +
    `<div class="tm">${r.project ? iso(r.project) + " · " : ""}${ltr(age(Date.now() - r.updatedAt))}${counts}</div>` +
    waiting
  );
}
function threadRow(r: Any): HTMLElement {
  const d = document.createElement("div");
  d.className = "trow" + (TH.open === r.id ? " on" : "");
  d.dataset.id = String(r.id);
  d.dataset.state = r.state;
  d.dataset.act = "thread-open";
  d.replaceChildren(consoleFragment(threadRowHtml(r)));
  return d;
}
function loadThreads(reset: boolean): void {
  const rows = $("trows");
  const p = threadQuery();
  if (!reset && TH.next) p.set("before", TH.next);
  const seq = ++TH.seq; // a slower older answer never overwrites a newer filter's list
  if (reset) loadHits(p.get("q") ?? "", seq);
  void fetch("/api/threads?" + p.toString(), { cache: "no-store" })
    .then((r) => r.json())
    .then((d) => {
      if (seq !== TH.seq) return;
      if (reset) rows.replaceChildren();
      document.getElementById("tmore")?.remove();
      (d.rows || []).forEach((r: Any) => rows.appendChild(threadRow(r)));
      TH.next = d.next;
      if (!rows.children.length) rows.append(element("div", "empty", tx("threads.empty")));
      if (d.next) {
        const more = element("button", "run tmore", tx("threads.loadOlder"));
        more.id = "tmore";
        more.dataset.act = "threads-older";
        rows.append(more);
      }
    })
    .catch(() => { if (seq === TH.seq) rows.replaceChildren(element("div", "empty", tx("threads.loadFailed"))); });
}
/** The messages matching the search box (FTS5 snippets, safe HTML from the server); a hit opens its thread. */
function loadHits(q: string, seq: number): void {
  const box = $("thits");
  if (!q) {
    box.replaceChildren();
    return;
  }
  const p = new URLSearchParams({ q, limit: "20" });
  if (TH.project) p.set("project", TH.project);
  void fetch("/api/search?" + p.toString(), { cache: "no-store" })
    .then((r) => r.json())
    .then((d) => {
      if (seq !== TH.seq) return;
      const rows: Any[] = d.rows || [];
      const results = document.createDocumentFragment();
      if (rows.length) results.append(element("div", "sec", tx("threads.hits")));
      for (const h of rows) {
        const hit = element("div", "thit");
        if (Number.isSafeInteger(h.threadId) && h.threadId > 0) {
          hit.dataset.act = "thread-open";
          hit.dataset.id = String(h.threadId);
        }
        const meta = element("div", "tm");
        if (h.threadRef) meta.append(ltrNode(h.threadRef), " · ");
        if (h.project) meta.append(element("bdi", "", h.project), " · ");
        meta.append(ltrNode(stamp(h.at)));
        hit.append(meta, snippetNode(h.snippet));
        results.append(hit);
      }
      box.replaceChildren(results);
    })
    .catch(() => { if (seq === TH.seq) box.replaceChildren(); });
}
function openThread(id: number): void {
  const seq = ++TH.paneSeq;
  if (TH.open !== id) {
    TH.open = id;
    TH.msgNext = undefined;
    // Hide the old conversation before the target of an upload or send changes.
    $("tform").hidden = true;
    $("tbody").replaceChildren();
    threadComposer.reset();
    threadInput.value = drafts.get(id)?.text ?? "";
  }
  document.querySelectorAll(".trow").forEach((el) => el.classList.toggle("on", (el as HTMLElement).dataset.id === String(id)));
  void fetch(`/api/threads/${id}?limit=50`, { cache: "no-store" })
    .then((r) => r.json())
    .then((v) => {
      if (TH.open !== id || seq !== TH.paneSeq) return;
      TH.msgNext = v.next;
      renderThreadPane(v);
      fitBox(threadInput);
    })
    .catch(() => {
      if (seq === TH.paneSeq) $("tbody").replaceChildren(element("div", "empty", tx("threads.loadFailed")));
    });
}
function messageHtml(m: Any, html?: string): string {
  // ADR-0061: the chief of staff spoke to a project's session — labelled so, never as the project or "neo".
  const who =
    m.kind === "agent_message" ? tx("threads.agentTo", { project: iso(m.project ?? "") }) : m.role === "user" ? t("threads.you") : m.project ? iso(m.project) : t("threads.neo");
  // Message text has no fixed direction (an English line in the Arabic console, or the reverse).
  // An assistant row arrives rendered by the server (m.html, ADR-0025); the operator's own text is escaped.
  const tone = m.tone ? ` tone-${esc(m.tone)}` : "";
  return `<div class="tmsg ${m.role === "user" ? "user" : ""}${tone}"><div class="tw">${who} · ${ltr(stamp(m.at))}</div><div dir="auto" class="tx">${m.role === "user" ? html ?? linesHtml(m.content) : formattedMessage(html ?? m.html ?? linesHtml(m.content))}</div></div>`;
}
/** A decision card's body (ADR-0049): the context, then each question's numbered options with what
 *  each one does, the recommended one marked, and the recommendation. Worker text runs in its own
 *  direction; numbers stay LTR. An old multi-question row lists each question first. Empty when the
 *  decision has no spec. */
function decisionCardHtml(spec: Any): string {
  // An engine card (ADR-0097) renders from its i18n keys in the operator's language; any other card as before.
  const engine = engineCardHtml(spec, catalogue(), FMT);
  if (engine) return engine;
  const qs: Any[] = spec?.questions ?? [];
  if (!qs.length) return "";
  let h = spec.context ? `<div dir="auto" class="rfo">${esc(spec.context)}</div>` : "";
  for (const q of qs) {
    if (qs.length > 1) h += `<div dir="auto">${esc(q.header ? `${q.header}: ${q.question}` : q.question)}</div>`;
    h += (q.options as string[])
      .map((label, i) => {
        const star = q.recommended === i ? ` <span class="tchip">⭐ ${t("decision.recommended")}</span>` : "";
        const detail = q.optionDetails?.[i] ? ` — <span dir="auto">${esc(q.optionDetails[i])}</span>` : "";
        return `<div>${ltr(i + 1 + ".")} <bdi dir="auto">${esc(label)}</bdi>${star}${detail}</div>`;
      })
      .join("");
  }
  const q0 = qs.length === 1 ? qs[0] : undefined;
  if (q0 && q0.recommended !== undefined) {
    const why = spec.recommendation ? ` — <span dir="auto">${esc(spec.recommendation)}</span>` : "";
    h += `<div>⭐ ${t("decision.recommended")}: ${ltr(q0.recommended + 1 + ".")} <bdi dir="auto">${esc(q0.options[q0.recommended])}</bdi>${why}</div>`;
  }
  return h;
}
function renderThreadPane(v: Any): void {
  const th = v.thread;
  // The operator may close any thread that is not closed yet (ADR-0038): it stops waiting.
  const close = !th.closedByOperator ? ` <button class="chip" data-act="thread-close" data-id="${th.id}">${t("threads.close")}</button>` : "";
  let h = `<div class="thead">${th.ref ? ltr(th.ref) : ""}${th.project ? " · " + iso(th.project) : ""} <span class="tchip st-${esc(th.state)}">${t(`threads.state.${th.state}`)}</span>${close}</div>`;
  h += `<div class="ttitle" dir="auto">${th.title ? esc(th.title) : t("threads.untitled")}</div>`;
  if (v.next) h += `<button class="run" id="tolder" data-act="thread-older">${t("threads.olderMessages")}</button>`;
  h += `<div id="tmsgs">${(v.messages as Any[]).slice().reverse().map((m) => messageHtml(m)).join("")}</div>`;
  if (v.decisions.length) {
    h += `<div class="tsect"><h4>${t("threads.decisions")}</h4>`;
    h += v.decisions.map((d: Any) => `<div class="tart"><span class="tchip">${t(`threads.decisionStatus.${d.status}`)}</span>${questionHtml(d)}${d.answer ? ` → ${iso(d.answer)}` : ""}${d.status === "open" ? decisionCardHtml(d.spec) : ""}</div>`).join("");
    h += "</div>";
  }
  if (v.todos.length) {
    h += `<div class="tsect"><h4>${t("threads.todos")}</h4>`;
    h += v.todos.map((x: Any) => `<div class="tart">${ltr("#" + x.id)}${sizeChipHtml(x, FMT)}<span class="tchip">${t(`threads.todoStatus.${x.status}`)}</span>${esc(x.project)}</div>`).join("");
    h += "</div>";
  }
  if (v.plans.length) {
    h += `<div class="tsect"><h4>${t("threads.plans")}</h4>`;
    h += v.plans
      .map((p: Any) => {
        const line = t("threads.planLine", { status: tx(`threads.planState.${p.state}`), done: p.stepsDone, total: p.stepsTotal, version: p.version });
        const buttons = (p.actions as string[])
          .map((a) => `<button class="chip${a === "drop" || a === "stop" ? " no" : ""}" data-act="plan" data-id="${p.id}" data-action="${esc(a)}" data-version="${p.version}" data-stamp="${esc(p.state)}" data-subject="plan:${p.id}">${t(`threads.planAction.${a}`)}</button>`)
          .join("");
        const documentLink = p.state === "candidate"
          ? `<a href="${esc(mdFileHref(`${p.folder}/${p.path}`, { id: p.id, version: p.version }))}" download>${t("item.plan.download")}</a>`
          : "";
        return `<div class="tart" data-subject="plan:${p.id}"><b>${iso(p.title)}</b><span class="rfo">${line}</span>${ltr(p.path)}<span class="rfo">${t(`threads.planSource.${p.source ?? "unknown"}`)}</span>${documentLink}${buttons}</div>`;
      })
      .join("");
    h += "</div>";
  }
  h += `<div class="tsect rfo">${t("threads.toolActions", { count: v.toolActions })}</div>`;
  $("tbody").replaceChildren(consoleFragment(h));
  enhanceCode($("tbody"));
  ($("tform") as HTMLFormElement).hidden = false;
  threadScroll.reset();
}
function olderMessages(): void {
  const id = TH.open;
  if (id === undefined || TH.msgNext === undefined) return;
  void fetch(`/api/threads/${id}?limit=50&before=${TH.msgNext}`, { cache: "no-store" })
    .then((r) => r.json())
    .then((v) => {
      if (TH.open !== id) return;
      TH.msgNext = v.next;
      // Older lines go above the viewport: the line being read keeps its place.
      threadScroll.preserve(() => {
        $("tmsgs").prepend(consoleFragment((v.messages as Any[]).slice().reverse().map((m) => messageHtml(m)).join("")));
        enhanceCode($("tmsgs"));
        if (!v.next) document.getElementById("tolder")?.remove();
      });
    })
    .catch(() => {});
}
/** A live line in the open thread: appended (feed `message` text is already safe HTML). */
function appendThreadLine(m: Any, html?: string): void {
  const box = document.getElementById("tmsgs");
  if (!box) return;
  box.append(consoleFragment(messageHtml(m, html)));
  enhanceCode(box);
  threadScroll.contentAdded();
}
/** A thread changed (SSE — a new line or a new state): its row moves to the top with its counts, or
 *  a new matching thread appears. The event is the whole list row. */
function onThreadEvent(e: Any): void {
  if (!TH.started) return;
  const rows = $("trows");
  const old = rows.querySelector(`.trow[data-id="${e.id}"]`);
  const matches =
    (!TH.project || e.project === TH.project) && (!val("tstate") || e.state === val("tstate")) && !val("torigin") && !val("tq").trim() && !val("tsince");
  if (!old && !matches) return;
  if (old && val("tstate") && e.state !== val("tstate")) {
    old.remove();
    return;
  }
  const stateChanged = (old as HTMLElement | null)?.dataset.state !== e.state;
  old?.remove();
  rows.querySelector(".empty")?.remove();
  rows.prepend(threadRow(e));
  // New lines already append live (appendThreadLine); only a new state needs the pane re-read.
  if (TH.open === e.id && stateChanged) openThread(e.id);
}
/** One attention item's buttons (ADR-0018) — remove, → todo, snooze, dismiss — through the one engine
 *  path, POST /api/card-action. The feed's `/attention` list and the project dashboard both use it.
 *  `answer` shows the engine's reply; a snoozed, dismissed or removed item's `row` goes (`drop`), and
 *  `dropped` runs after; a refusal keeps the row (its answer may point at → todo). */
function attentionButtons(it: Any, snoozeHours: number, box: HTMLElement, row: HTMLElement, answer: (text: string) => void, dropped?: () => void): void {
  ((it.actions as string[] | undefined) ?? ["todo", "snooze", "dismiss"]).forEach((action) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = tx(`attention.${action}`, { id: it.id, hours: snoozeHours });
    b.dataset.subject = `att:${it.id}`;
    if (typeof it.stamp === "string" && it.stamp) b.dataset.stamp = it.stamp;
    b.onclick = () => {
      // The toast carries the reply ("→ todo #912", or why it was refused); the row keeps it too. The stamp is read
      // at the press: a `card` event may have moved it since the button was drawn.
      void cardAct(b, { kind: "attention", id: it.id, action, ...(b.dataset.stamp ? { stamp: b.dataset.stamp } : {}) }).then((r) => {
        answer(r.text);
        if ((r.data as Any)?.drop) {
          row.remove();
          dropped?.();
        }
      });
    };
    box.appendChild(b);
  });
}
/** `/attention` (ADR-0018): the list, then one row of buttons per item — → todo, snooze, dismiss. A
 *  snoozed or dismissed item's row goes; → todo stays (a second tap shows the todo). */
function renderAttention(e: Any, id?: number): void {
  const d = feedMsg(`<div dir="auto" style="white-space:pre-wrap">${esc(e.text)}</div>`, "out", null, undefined, e.at, id);
  for (const it of e.items as Any[]) {
    const row = document.createElement("div");
    row.className = "acts";
    attentionButtons(it, e.snoozeHours, row, row, (text) => feedMsg("⋯ " + esc(text), "me", null));
    d.appendChild(row);
  }
}

// ── Projects (P6, spec §9): one card per project · one project's dashboard ──────────────────────
const PJ = { open: undefined as string | undefined, seq: 0, detailSeq: 0 };
/** Health reuses the thread-state chip colours: ok green, attention amber, down red, unknown plain. */
const HEALTH_CLASS: Record<string, string> = { ok: "st-done", attention: "st-waiting", down: "st-failed", unknown: "" };
const SEV_ICON: Record<string, string> = { high: "🔴", normal: "🟡", low: "⚪" };
function healthChip(h: string): string {
  return `<span class="tchip ${HEALTH_CLASS[h] ?? ""}">${t(`pj.health.${h}`)}</span>`;
}
/** ADR-0065: what needs the operator, then housekeeping — never the producers' severities. */
function attentionCounts(s: Any): string {
  const parts = [...(s.needs ? [tx("pj.needs", { n: ltr(s.needs) })] : []), ...(s.housekeeping ? [tx("pj.housekeeping", { n: ltr(s.housekeeping) })] : [])];
  return parts.length ? parts.join(" · ") : t("pj.noAttention");
}
/** The dashboard and the strip describe the same item, using the waiting-work owner. */
function needContext(it: Any, label: string): string {
  const kind = it.badge ? tx(`att.kind.${it.badge}`) : it.action === "retry" ? tx("todoDetail.status.failed") : label;
  const owner = it.owner ? `<span data-owner="${esc(it.owner)}">${t("pins.owner", { name: tx(`waiting.owner.${it.owner}`) })}</span>` : "";
  return `<span class="need-kind">${esc(kind)}</span><span data-age>${ltr(age(Date.now() - it.since))}</span>${owner}`;
}
function projectCard(s: Any): string {
  const state = s.state ? t(`pj.state.${s.state}`) : t("pj.noSession");
  const item = s.next;
  const note = item
    ? `<span class="pjwhy" dir="auto">${esc(item.why)}</span><span class="pjmeta">${needContext(item, tx(`pins.kind.${item.kind}`))}</span>`
    : `<span class="pjmeta">${attentionCounts(s)}${s.waits ? " · " + iso(s.waits) : ""}</span>`;
  // Every shortcut is read-only. Even a failed todo opens its detail before a retry.
  const action = item ? `<button type="button" class="pinact" data-act="project-next" data-ref="${esc(item.ref)}">${t(`pins.action.${item.action === "retry" ? "review" : item.action}`)}</button>` : "";
  return (
    `<div class="trow pjrow${PJ.open === s.name ? " on" : ""}" data-project="${esc(s.name)}">` +
    `<button type="button" class="pjopen" data-act="project-open">` +
    `<span class="pjname"><span class="tt"><span class="ttl">${iso(s.name)}</span>${healthChip(s.health)}</span>` +
    `<span class="tm">${state} · ${tx("pj.queueCount", { n: ltr(s.queue) })}${item ? " · " + attentionCounts(s) : ""}</span></span>` +
    `<span class="pjinfo">${note}</span></button>${action}</div>`
  );
}
function loadProjects(): void {
  loadHosts();
  loadChangesets();
  const seq = ++PJ.seq; // a slower older answer never overwrites a newer list
  void fetch("/api/projects", { cache: "no-store" })
    .then((r) => r.json())
    .then((d) => {
      if (seq !== PJ.seq) return;
      const rows: Any[] = d.rows || [];
      const box = $("pjrows");
      const head = `<div class="pjhead"><h2>${t("pj.overview")}</h2><span>${tx("pj.count", { n: ltr(d.total) })}</span></div>`;
      const html = head + (rows.length ? rows.map(projectCard).join("") : `<div class="empty">${t("pj.empty")}</div>`);
      box.replaceChildren(consoleFragment(html));
      if (d.total > rows.length) box.append(element("div", "empty", tx("pj.more", { n: d.total - rows.length })));
    })
    .catch(() => {
      if (seq === PJ.seq) $("pjrows").replaceChildren(element("div", "empty", tx("pj.loadFailed")));
    });
}
/** The Environments panel (W5 §10.3): `GET /api/deploys?project=`. Any refusal or empty answer leaves it hidden, so a
 *  project without deploy targets, or an engine without deploys, shows nothing. */
function loadEnvironments(project: string): void {
  void fetch(`/api/deploys?project=${encodeURIComponent(project)}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      const el = document.getElementById("pjenv");
      if (!el || PJ.open !== project) return;
      el.replaceChildren(consoleFragment(d?.ok ? environmentsHtml({ frozen: !!d.frozen, targets: d.targets ?? [], cards: d.cards ?? [] }, FMT) : ""));
    })
    .catch(() => undefined);
}
/** The Hosts panel (W5 §10.3), beside the project list: `GET /api/hosts`; hidden when there is none. */
function loadHosts(): void {
  void fetch("/api/hosts", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      $("hostspanel").replaceChildren(consoleFragment(d?.ok ? hostsHtml(d.hosts ?? [], FMT) : ""));
    })
    .catch(() => undefined);
}
/** The change-sets panel (W6 §10.3): `GET /api/changesets?state=open`. Any refusal or empty list leaves it hidden. */
function loadChangesets(): void {
  void fetch("/api/changesets?state=open", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      $("cspanel").replaceChildren(consoleFragment(d?.ok ? changesetsPanelHtml(d.items ?? [], FMT) : ""));
    })
    .catch(() => undefined);
}
/** Projects and change-sets share a pane. Even reopening the same project supersedes an earlier request. */
function loadProjectDetail(project: string | undefined, url: string, render: (data: Any | null) => void): void {
  const seq = ++PJ.detailSeq;
  PJ.open = project;
  document.querySelectorAll<HTMLElement>("#pjrows .trow").forEach((el) => el.classList.toggle("on", el.dataset.project === project));
  const body = $("pjbody");
  body.replaceChildren(element("div", "fe", tx("pj.loading")));
  void fetch(url, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (seq === PJ.detailSeq) render(data);
    })
    .catch(() => {
      if (seq === PJ.detailSeq) body.replaceChildren(element("div", "empty", tx("pj.loadFailed")));
    });
}
/** One change-set's sheet (plan, handoffs, matrices) in the project pane. */
function openChangeset(id: number): void {
  enterDetail("vprojects");
  loadProjectDetail(undefined, `/api/changesets/${id}`, (d) => {
    if (d?.ok) $("pjbody").replaceChildren(consoleFragment(changesetSheetHtml(d, FMT)));
    else $("pjbody").replaceChildren(element("div", "fe", tx("pj.loadFailed")));
  });
}
/** Approve / Reject on the card: the plan-hash prefix goes with it; the engine refuses a stale card. */
function csAnswer(el: HTMLElement): void {
  void act(el, `/api/changesets/${Number(el.dataset.id)}/answer`, { action: el.dataset.action ?? "", hash: el.dataset.hash ?? "" }).then(() => loadChangesets());
}
/** Armed Cancel buttons by change-set id → when armed (two-tap confirm, ./confirm.ts). */
const csArms = new Map<number, number>();
function csCancel(el: HTMLElement): void {
  const id = Number(el.dataset.id);
  const now = Date.now();
  const tap = confirmTap(armedFor(csArms, id, now), now);
  if (tap === "arm") {
    csArms.set(id, now);
    el.textContent = tx("cs.button.cancelConfirm");
    setTimeout(() => {
      if (el.isConnected && armedFor(csArms, id, Date.now()) === undefined) el.textContent = tx("cs.button.cancel");
    }, CONFIRM_WINDOW_MS + 50);
  }
  if (tap !== "fire") return;
  csArms.delete(id);
  void act(el, `/api/changesets/${id}/cancel`, {}).then(() => loadChangesets());
}
/** The project's catalogue block (W6 §10.3): hidden for a project with no catalogue entry or an engine without one. */
function loadCatalog(project: string): void {
  void fetch(`/api/catalog/${encodeURIComponent(project)}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      const el = document.getElementById("pjcat");
      if (!el || PJ.open !== project) return;
      el.replaceChildren(consoleFragment(d?.ok ? catalogBlockHtml(d, FMT) : ""));
    })
    .catch(() => undefined);
}
/** Accept or Reject the waiting catalogue version: the full hash goes with it; the engine refuses a stale one. */
function catalogAnswer(el: HTMLElement): void {
  const project = el.dataset.project ?? "";
  void act(el, `/api/catalog/${el.dataset.action === "accept" ? "accept" : "reject"}`, { project, hash: el.dataset.hash ?? "" }).then(() => loadCatalog(project));
}
/** Run the missing compatibility cells of an API in the background, then show the matrix as it is. */
function compatCheck(el: HTMLElement): void {
  const api = el.dataset.api ?? "";
  const box = el.closest<HTMLElement>(".cmxbox");
  void act(el, "/api/compat/check", { api }, tx("compat.started")).then(() => {
    void fetch(`/api/compat?api=${encodeURIComponent(api)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.ok && box?.isConnected) box.replaceWith(consoleFragment(matrixHtml(d, FMT)));
      })
      .catch(() => undefined);
  });
}
/** An open deploy card's button: the full hash goes with it; the engine refuses a stale card. */
function deployAnswer(el: HTMLElement): void {
  void act(el, "/api/deploy/answer", { id: Number(el.dataset.id), action: el.dataset.action ?? "", hash: el.dataset.hash ?? "" }).then(() => {
    if (PJ.open) loadEnvironments(PJ.open);
  });
}
/** Acknowledge an unknown host operation: unfreezes the host. */
function hostAck(el: HTMLElement): void {
  void act(el, "/api/hosts/acknowledge", { name: el.dataset.name ?? "" }).then(() => loadHosts());
}
function showProject(name: string, review = false): void {
  const initialFocus = document.activeElement;
  loadProjectDetail(name, `/api/projects/${encodeURIComponent(name)}`, (v) => {
    if (!v) $("pjbody").replaceChildren(consoleFragment(`<div class="empty">${tx("pj.unknown", { name: iso(name) })}</div>`));
    else {
      renderProjectPane(v);
      if (!review || v.name !== name || document.activeElement !== initialFocus) return;
      const needs = document.querySelector<HTMLElement>("#vprojects.on #pjatth");
      if (!needs) return;
      needs.tabIndex = -1;
      needs.focus({ preventScroll: true });
      needs.scrollIntoView({ block: "center" });
    }
  });
}
/** A section of the dashboard: its heading and its rows, or "nothing here". */
function pjSect(key: string, rows: string[], vars?: Vars): string {
  return `<div class="tsect"><h4>${t(key, vars)}</h4>${rows.length ? rows.join("") : `<div class="tart rfo">${t("pj.none")}</div>`}</div>`;
}
function threadChip(th: Any): string {
  return `<button class="chip" data-act="project-thread" data-id="${th.id}">${ltr(th.ref)}</button>`;
}
/** The project's Memory panel (W7 §11.3): the index state as two meters, notes by type, dangling and unlinked
 *  links, the newest notes with Remove, and Tidy. Pure: the page's helpers only. Every number, path, file name
 *  and date is an LTR isolate (`ltr`), so Arabic never reorders them. */
function memoryPanelHtml(m: Any, project = ""): string {
  const head = `<h4>${t("mem.title")}</h4>`;
  if (m.state === "off" || m.state === "empty") return `<div class="tsect mem" data-state="${esc(m.state)}">${head}<div class="tart rfo">${t(`mem.${m.state}`)}</div></div>`;
  const kb = (n: number): string => String(Math.round(n / 100) / 10);
  const i = m.index;
  const meter = (key: string, used: number, max: number, value: string): string => {
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    return (
      `<div class="memrow"><span>${t(key)}</span>${ltr(value)}</div>` +
      `<div class="memmeter" role="meter" aria-label="${esc(tx(key))}" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${used}"><i style="width:${pct}%"></i></div>`
    );
  };
  const files = (list: { n: number; files: string[] }, key: string): string =>
    list.n
      ? `<div class="tart"><span class="rfo">${tx(key, { n: ltr(list.n) })}</span>${list.files.map((f) => ltr(f)).join(" ")}${list.n > list.files.length ? ` <span class="rfo">${tx("mem.more", { n: ltr(list.n - list.files.length) })}</span>` : ""}</div>`
      : "";
  let h = `<div class="tsect mem" data-state="${esc(m.state)}">${head}<div class="tart"><span class="tchip memst">${t(`mem.state.${m.state}`)}</span><span>${tx("mem.notes", { n: ltr(m.notes) })}</span>`;
  h += `<button class="chip" type="button" data-act="memory-tidy" data-project="${esc(project)}">${t("mem.tidy")}</button></div>`;
  h += meter("mem.meter.lines", i.lines, i.maxLines, `${i.lines} / ${i.maxLines}`);
  h += meter("mem.meter.bytes", i.bytes, i.maxBytes, `${kb(i.bytes)} / ${kb(i.maxBytes)} ${tx("mem.unit.kb")}`);
  if (i.notLoadedLines > 0) h += `<div class="tart memwarn">${tx("mem.notLoaded", { n: ltr(i.notLoadedLines) })}</div>`;
  if (m.dir) h += `<div class="tart"><span class="rfo">${t("mem.folder")}</span>${ltr(m.dir)}</div>`;
  if ((m.byType as Any[]).length) h += `<div class="tart"><span class="rfo">${t("mem.byType")}</span>${(m.byType as Any[]).map((x) => `${iso(x.type)} ${ltr(x.n)}`).join(", ")}</div>`;
  h += files(m.dangling, "mem.dangling") + files(m.unlinked, "mem.unlinked");
  if (m.indexed !== undefined) h += `<div class="tart rfo">${tx("mem.indexed", { n: ltr(m.indexed) })}</div>`;
  h += `<h4>${t("mem.newest")}</h4>`;
  for (const n of m.newest as Any[]) {
    const when = n.modified ? ltr(numericDate(n.modified)) : `<span class="rfo">${t("mem.undated")}</span>`;
    h +=
      `<div class="tart">${ltr(n.file)}<span class="tchip">${iso(n.type)}</span>${when}` +
      `<button class="chip" type="button" data-act="memory-forget" data-project="${esc(project)}" data-file="${esc(n.file)}" data-sha="${esc(n.sha256)}">${t("mem.remove")}</button>` +
      `${n.description ? `<div class="rfo memdesc" dir="auto">${esc(n.description)}</div>` : ""}</div>`;
  }
  return h + "</div>";
}
/** Tidy: asks the engine to run the memory-tidy loop for the project. The words come from the catalogue. */
function memoryTidy(el: HTMLElement): void {
  void act(el, "/api/memory/tidy", { project: el.dataset.project ?? "" }, undefined, (ok, text, data) =>
    ok ? tx((data as Any)?.running ? "mem.toast.tidyRunning" : (data as Any)?.queued ? "mem.toast.tidyQueued" : "mem.toast.tidyStarted") : i18n.exists(`mem.error.${text}`) ? tx(`mem.error.${text}`) : tx("toast.failed"),
  );
}
/** Remove: asks first; the request carries the hash the panel showed, so a note that changed is not removed. */
function memoryForget(el: HTMLElement): void {
  const project = el.dataset.project ?? "";
  const file = el.dataset.file ?? "";
  if (!confirm(tx("mem.confirmRemove", { file, project }))) return;
  void act(el, "/api/memory/forget", { project, file, sha256: el.dataset.sha ?? "" }, tx("mem.toast.removed"), (ok, text) => (ok ? tx("mem.toast.removed") : i18n.exists(`mem.error.${text}`) ? tx(`mem.error.${text}`) : tx("toast.failed"))).then((r) => {
    if (r.ok && PJ.open === project) showProject(project);
  });
}
function renderProjectPane(v: Any): void {
  const now = Date.now();
  let h = `<div class="thead">${healthChip(v.health)}${ltr(v.folder)}</div><div class="ttitle">${iso(v.name)}</div>`;
  // NOW — what runs, and the thread it works.
  const n = v.now;
  h += pjSect("pj.sect.now", [
    n
      ? `<div class="tart"><span class="tchip">${t(`pj.state.${n.state}`)}</span><span dir="auto">${esc(n.line)}</span>${n.thread ? threadChip(n.thread) + `<span dir="auto">${esc(n.thread.title)}</span>` : ""}</div>`
      : `<div class="tart rfo">${t("pj.noSession")}</div>`,
  ]);
  // QUEUE — running first, then the queue in order.
  h += pjSect(
    "pj.sect.queue",
    (v.queue as Any[]).map((x) => todoRowHtml(x, `<span class="tchip">${x.status === "running" ? t("pj.running") : t("pj.queued", { pos: x.position })}</span>`)),
  );
  // GIT — read live; a failed read is named, never hidden.
  const g = v.git || {};
  const git: string[] = [];
  if (g.branch || g.lastCommit) {
    const [sha, ...subject] = String(g.lastCommit || "").split(" ");
    const when = g.lastCommitAt ? `<span class="rfo">${t("pj.ago", { age: age(now - g.lastCommitAt) })}</span>` : "";
    git.push(`<div class="tart">${g.branch ? ltr(g.branch) : ""}${sha ? ltr(sha) : ""}<span dir="auto">${esc(subject.join(" "))}</span>${when}</div>`);
  }
  const facts: string[] = [];
  if (g.noUpstream) facts.push(t("pj.git.noUpstream"));
  else if (g.unpushed !== undefined) facts.push(t("pj.git.unpushed", { n: g.unpushed }));
  if (g.dirty !== undefined) facts.push(t("pj.git.dirty", { n: g.dirty }));
  if (g.worktrees !== undefined) facts.push(t("pj.git.worktrees", { n: g.worktrees }));
  if (facts.length) git.push(`<div class="tart rfo">${facts.join(" · ")}</div>`);
  if (g.drift) git.push(`<div class="tart">${ltr(`${g.drift.from} → ${g.drift.to}`)}<span class="rfo">${t("pj.git.ahead", { n: g.drift.ahead })}</span></div>`);
  // DEPLOY — only when the project configures deployedVersionUrl (the scan's probe, P6 6.3).
  if (g.undeployed !== undefined) git.push(`<div class="tart">${tx("pj.git.undeployed", { n: g.undeployed, branch: ltr(g.deployBranch), sha: ltr(g.deployedSha) })}</div>`);
  else if (g.deployError) git.push(`<div class="tart pjerr">${t("pj.git.deployError")}${ltr(g.deployError)}</div>`);
  if (g.error) git.push(`<div class="tart pjerr">${t("pj.git.error")}${ltr(g.error)}</div>`);
  h += pjSect("pj.sect.git", git);
  // GITHUB — the last scan's counts, when it last worked, and its error.
  const gh = v.github || {};
  const ghRows = [`<div class="tart">${t("pj.gh.counts", { prs: gh.prs || 0, ci: gh.ciFailed || 0, issues: gh.issues || 0, alerts: gh.alerts || 0 })}</div>`];
  ghRows.push(`<div class="tart rfo">${gh.scannedAt ? t("pj.gh.scanned", { age: age(now - gh.scannedAt) }) : t("pj.gh.never")}</div>`);
  if (gh.error) ghRows.push(`<div class="tart pjerr">${t("pj.gh.error")}${ltr(gh.error)}</div>`);
  h += pjSect("pj.sect.github", ghRows);
  // DECIDE — open decisions, oldest first.
  h += pjSect(
    "pj.sect.decide",
    (v.decisions as Any[]).map((d) => `<div class="tart"><span dir="auto">${engineTitleHtml(d.spec, catalogue(), FMT) ?? esc(d.question)}</span><span class="rfo">${esc(age(d.ageMs))}</span>${d.ref ? ltr(d.ref) : ""}${decisionCardHtml(d.spec)}</div>`),
  );
  // PLANS — status and steps; a plan whose file is gone says so (spec §11.7).
  h += pjSect(
    "pj.sect.plans",
    (v.plans as Any[]).map(
      (p) =>
        `<div class="tart"><b>${iso(p.title)}</b><span class="rfo">${tx("pj.planLine", { status: esc(tx(`threads.planStatus.${p.status}`)), steps: ltr(p.steps) })}</span>` +
        `${p.fileMissing ? `<span class="tchip st-failed">${t("pj.fileMissing")}</span>` : ""}${p.ref ? ltr(p.ref) : ""}</div>`,
    ),
  );
  // PULL REQUESTS and DEPENDENCY UPDATES (ADR-0097): the project's PR links, and each base branch's group sheet.
  if (v.prs) h += pjSect("pj.sect.prs", prBlockHtml(v.prs as Any[], FMT), { n: (v.prs as Any[]).length });
  if (v.depGroups) h += pjSect("pj.sect.deps", (v.depGroups as Any[]).map((g) => depSheetHtml(g, FMT)), { n: (v.depGroups as Any[]).reduce((n: number, g: Any) => n + g.count, 0) });
  // ENVIRONMENTS — the deploy targets and the open deploy cards (W5 §10.3); filled in below, hidden when the project has none.
  h += `<div id="pjenv"></div><div id="pjcat"></div>`;
  // ATTENTION — each item with the shared one-tap buttons (filled in below).
  // ADR-0065: what needs the operator first; housekeeping collapsed under its count.
  // Grouped by the needs-you list itself, so the section always matches the badge: a hidden needs-you
  // item moves to housekeeping (where Pin brings it back), a pinned housekeeping item moves up.
  const needRefs = new Set(((v.needsYou ?? []) as Any[]).map((it) => it.ref));
  const needs = (v.attention as Any[]).filter((it) => needRefs.has(`att:${it.id}`));
  const house = (v.attention as Any[]).filter((it) => !needRefs.has(`att:${it.id}`));
  // The section is the project's share of the needs-you list (the badge's count): plans, decisions and
  // failed todos as strip rows, then the needs-you attention items with their own buttons.
  const others = ((v.needsYou ?? []) as Any[]).filter((it) => it.kind !== "attention");
  h +=
    `<div class="tsect"><h4 id="pjatth">${tx("pj.sect.needsYou", { n: ltr(others.length + needs.length) })}</h4><div class="rfo pjnote" id="pjnote"></div><div id="pjneeds" class="pinl"></div><div id="pjatt"></div>` +
    (house.length ? `<details class="hk"><summary id="pjhkh">${tx("pj.sect.housekeeping", { n: ltr(house.length) })}</summary><div id="pjhk"></div></details>` : "") +
    `</div>`;
  // THREADS — each opens in the Threads tab.
  h += pjSect(
    "pj.sect.threads",
    (v.threads as Any[]).map(
      (th) => `<div class="tart">${threadChip(th)}<span class="tchip st-${esc(th.state)}">${t(`threads.state.${th.state}`)}</span><span dir="auto">${esc(th.title)}</span><span class="rfo">${esc(age(now - th.updatedAt))}</span></div>`,
    ),
  );
  // INCIDENTS — the project's non-resolved incidents (WCCA W2 §8.3); numbers stay left-to-right.
  if (v.incidents) {
    const inc = v.incidents as Any;
    h += pjSect("pj.sect.incidents", [`<div class="tart">${tx("pj.incidents", { open: ltr(inc.open), reopened: ltr(inc.reopened) })}</div>`]);
  }
  // SCORECARD — verdicts, claim mismatches, contracts, tester and the review fix rate (ADR-0115); numbers stay left-to-right.
  if (v.scorecard) h += scorecardHtml(v.scorecard, FMT);
  // RESTART-GATED — Neo only: built but not running.
  if (v.restartGated) h += pjSect("pj.sect.restart", (v.restartGated as Any[]).map((r) => `<div class="tart"><span dir="auto">${esc(r.title)}</span></div>`));
  // MEMORY — the project's auto-memory (W7 §11.3); only when the engine has the views and the project is tracked.
  if (v.memory) h += memoryPanelHtml(v.memory, v.name);
  $("pjbody").replaceChildren(consoleFragment(h));
  loadEnvironments(v.name);
  loadCatalog(v.name);
  const box = $("pjatt");
  const reload = (): void => {
    loadPins();
    if (box.isConnected) showProject(v.name);
  };
  for (const it of others) $("pjneeds").appendChild(pinRow(it, reload));
  if (!needs.length && !others.length) box.replaceChildren(element("div", "tart rfo", tx("pj.none")));
  const recount = (): void => {
    if (!box.isConnected) return;
    $("pjatth").replaceChildren(consoleFragment(tx("pj.sect.needsYou", { n: ltr(others.length + box.querySelectorAll(".tart[data-att]").length) })));
    const hk = document.getElementById("pjhk");
    if (hk) $("pjhkh").replaceChildren(consoleFragment(tx("pj.sect.housekeeping", { n: ltr(hk.querySelectorAll(".tart[data-att]").length) })));
  };
  [...needs, ...house].forEach((it) => {
    const row = document.createElement("div");
    row.className = "tart";
    row.dataset.att = String(it.id);
    // A project note names its sender (ADR-0043).
    const from = it.fromProject ? `<span class="rfo" dir="auto">${tx("pj.noteFrom", { project: esc(it.fromProject) })}</span>` : "";
    // A note's kind (`question` too) and, once it moved on, its state (`acknowledged`, `answered`) — ADR-0050.
    const chip = it.noteKind ? `<span class="rfo">${tx(`notes.kind.${it.noteKind}`)}${it.noteState && it.noteState !== "open" ? " · " + tx(`notes.state.${it.noteState}`) : ""}</span>` : "";
    row.replaceChildren(consoleFragment(attentionItemHtml(it, chip, from)));
    attentionButtons(it, v.snoozeHours, row, row, (text) => {
      if (box.isConnected) $("pjnote").textContent = text;
    }, () => {
      recount();
      loadProjects();
    });
    // Pin puts any item on the strip (and brings back a hidden one); a needs-you item is already there.
    if (it.pinned || !needRefs.has(`att:${it.id}`)) {
      const b = document.createElement("button");
      b.className = "chip";
      b.type = "button";
      b.textContent = tx(it.pinned ? "pins.unpin" : "pins.pin");
      b.onclick = () => void act(b, "/api/pin", { ref: `att:${it.id}`, state: it.pinned ? null : "pinned" }, tx(it.pinned ? "pins.unpinned" : "pins.pinned")).then(reload);
      row.appendChild(b);
    }
    (needRefs.has(`att:${it.id}`) ? box : $("pjhk")).appendChild(row);
  });
}
/** The facts a description template may name (ADR-0059). A fact an item lacks reads `att.unknown`. */
/** Facts that are references: shown as "#N". */
/** The kinds the verification step raises (ADR-0085): they carry their own taps, not a worker brief. */
const VERIFY_BADGES = new Set(["policy_changed", "acceptance", "verify_unavailable", "verdict_stale", "todo_wait", "host_drift", "host_unknown_op", "catalog_changed", "catalog_conflict", "catalog_invalid", "catalog_ignored", "catalog_dangling", "catalog_cycle"]);
/** Text facts read left to right: a version string (W5). */
const LTR_TEXT_FACTS = new Set(["sha", "version", "minVersion", "ref", "name", "others", "window", "share", "projected", "tokens"]);
/** A policy hash shows its first characters, as Telegram's text does. */
const HASH_SHOWN = 12;
const ATT_REFS = new Set(["pr", "issue", "alert", "decision", "todo", "incident"]);
const ATT_FACTS = ["sha", "age", "label", "reason", "decision", "pct", "model", "files", "days", "pr", "dep", "from", "to", "workflow", "branch", "issue", "severity", "alert", "secretType", "ahead", "upstream", "base", "hours", "path", "hash", "todo", "unmet", "items", "incident", "project", "events", "state", "loop", "key", "paths", "launch", "more", "count", "rounds", "authors", "major", "failing", "local", "remote", "why", "lines", "bytes", "notLoaded", "host", "env", "fails", "version", "minVersion", "freeMb", "minMb", "services", "ref", "name", "others", "minutes", "text", "window", "share", "projected", "tokens"];
/** One attention item, self-explaining (ADR-0059): severity, #id, its kind badge and project, a plain title,
 *  why it is there (`att.why.<badge>` from its facts), its links, what → todo will do (`att.next.<badge>`)
 *  and the exact brief on tap. Every value is escaped and isolated (`iso`), so ids and branch names stay
 *  left-to-right in Arabic. */
function attentionItemHtml(it: Any, noteChip: string, from: string): string {
  const facts = (it.facts ?? {}) as Record<string, string | number>;
  const vars: Record<string, string> = {};
  // A ref keeps its "#", a percentage its "%", and both stay one left-to-right unit in Arabic (#31, not 31#).
  for (const k of ATT_FACTS) {
    const v = facts[k];
    vars[k] = v === undefined || v === "" ? iso(tx("att.unknown")) : ATT_REFS.has(k) ? ltr(`#${v}`) : k === "pct" ? ltr(`${v}%`) : typeof v === "number" ? ltr(v) : k === "paths" || LTR_TEXT_FACTS.has(k) ? ltr(v) : k === "hash" ? ltr(String(v).slice(0, HASH_SHOWN)) : iso(v);
  }
  // "and N more" after the shown paths: from the catalogue, the number a left-to-right run; nothing when there are no more.
  vars.more = typeof facts.more === "number" && facts.more > 0 ? ` ${tx("att.andMore", { n: ltr(facts.more) })}` : "";
  if (typeof facts.since === "number") vars.age = ltr(age(Date.now() - facts.since));
  // A coded fact (a history reason code) reads in the operator's language from its own catalogue section.
  for (const [k, section] of Object.entries(CODED_FACTS[it.badge] ?? {})) {
    const v = facts[k];
    if (v !== undefined && i18n.exists(`${section}.${v}`)) vars[k] = esc(tx(`${section}.${v}`));
  }
  const badge = esc(it.badge ?? "other");
  const links = ((it.links ?? []) as Any[])
    .map((l) => (typeof l.href === "string" && /^https?:\/\//.test(l.href) ? `<a href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${l.kind === "url" ? esc(tx("att.openLink")) : ltr(l.label)}</a>` : ltr(l.label)))
    .join(" · ");
  // A verification item has no brief: its taps are the next step, and its own catalogue line says what each does.
  const next = it.brief
    ? `<div class="rfo">${esc(tx("att.nextLabel"))} ${esc(tx(`att.next.${badge}`))}</div><details class="rfo"><summary>${esc(tx("att.showBrief"))}</summary><div dir="auto" style="white-space:pre-wrap">${esc(it.brief)}</div></details>`
    : VERIFY_BADGES.has(badge)
      ? `<div class="rfo">${esc(tx(`att.next.${badge}`))}</div>`
      : `<div class="rfo">${esc(tx("att.noBrief"))}</div>`;
  return (
    `<div style="flex:1 1 100%;min-width:0"><div><span>${SEV_ICON[it.severity] ?? ""}</span> ${ltr("#" + it.id)} <span class="tchip">${esc(tx(`att.kind.${badge}`))}</span> ${iso(it.project ?? "")}${noteChip}${from} <span class="rfo">${esc(age(it.ageMs))}</span></div>` +
    `<div dir="auto"><b>${esc(it.plain ?? it.title)}</b></div>` +
    // A reason with a gap (an older row, until its next scan) is not shown: the item's own title stands in.
    `<div class="rfo" dir="auto">${it.reasonOk === false ? esc(it.title) : tx(`att.why.${badge}`, vars)}</div>` +
    (links ? `<div class="rfo">${links}</div>` : "") +
    next +
    `</div>`
  );
}
/** A Workspace shortcut selects only a current, unambiguous entry in the existing form.
 * The URL contains no task text or path. It cannot change a draft, pin a session or send. */
async function prepareProjectTask(name: string) {
  const hash = location.hash;
  const repo = $("repo") as HTMLSelectElement;
  const task = $("task") as HTMLTextAreaElement;
  const send = $("open-project") as HTMLButtonElement;
  if (task.value || repo.disabled || send.disabled) return toast(tx("newProject.draftBusy"), false);
  // Start typing before dashboard data arrives. The temporary option has
  // no folder value, even if a keyboard shortcut tries to submit the form.
  const before = repoRead;
  const pending = new Option(tx("newProject.checking", { name }), "", false, true);
  repo.disabled = send.disabled = true;
  repo.prepend(pending);
  repo.selectedIndex = 0;
  const label = document.querySelector<HTMLElement>('[data-i18n="newProject.section"]');
  if (label) label.textContent = tx("newProject.taskSection");
  send.textContent = tx("newProject.sendTask");
  if (MEDIUM.matches) setDrawer(true, false);
  task.focus({ preventScroll: true });
  task.scrollIntoView({ block: "nearest" });
  try {
    await (stateLoad ?? loadState());
    pending.remove();
    const matches = Array.from(repo.options).filter(o => o.value && !/\s/.test(o.value) && o.value.split("/").pop() === name);
    if (location.hash !== hash || before === repoRead || matches.length !== 1) {
      repo.value = "";
      toast(tx("newProject.notFound"), false);
      return;
    }
    repo.value = matches[0]!.value;
  } finally {
    pending.remove();
    repo.disabled = send.disabled = false;
  }
}

/** A console link `#project=<name>` (the Telegram dashboard's "open console") opens that project. */
function openFromHash(): void {
  const m = /^#(project|history|task|project-history|project-review)=(.+)$/.exec(location.hash);
  if (!m) return;
  let name: string;
  try {
    name = decodeURIComponent(m[2]!);
  } catch {
    return; // a malformed link (`#project=%E0`) is ignored — it must never stop the console starting
  }
  if (m[1] === "task" || m[1] === "project-history") {
    if (!/^[\w.-]{1,100}$/.test(name)) return;
    if (m[1] === "task") return void prepareProjectTask(name);
    tab("history");
    return historyPanel.filterProject(name);
  }
  if (m[1] === "history") {
    // A Telegram `/find` reply links here with its query (ADR-0067).
    tab("history");
    return historyPanel.search(name);
  }
  if (m[1] === "project-review" && !/^[\w.-]{1,100}$/.test(name)) return;
  tab("projects");
  enterDetail("vprojects");
  showProject(name, m[1] === "project-review");
}
/** Close a thread (ADR-0038): confirm, then the engine's one close action, then redraw the thread. */
function closeThread(id: number, btn: Element | null): void {
  if (!confirm(tx("threads.confirmClose"))) return;
  void act(btn, "/api/thread/close", { id }).then((r) => {
      const d = (r.data ?? {}) as Any;
      // linesHtml: dir="auto" and the count stays an LTR run inside Arabic (the numbers rule).
      if (d.ok) feedMsg("⋯ " + linesHtml(tx("threads.closedNote", { decisions: d.decisions })), "me", null);
      openThread(id);
      loadThreads(true);
  });
}
/** A plan button in a list row (ADR-0102): Changes opens its compose box; Drop and Stop ask first (they end work);
 *  every other action goes at once, carrying the stamp the button was drawn with. */
function planPress(id: number, action: string, version: number, btn: HTMLElement): void {
  const stamp = btn.dataset.stamp;
  if (action === "changes") return changesForm(btn.closest<HTMLElement>(".tart") ?? btn.parentElement!, id, version, stamp, () => {});
  if (["drop", "dismiss", "adopt"].includes(action) && !confirm(tx(`item.plan.confirm${action[0]!.toUpperCase()}${action.slice(1)}`))) return;
  if (action === "stop" && !confirm(tx("card.plan.confirmStop"))) return;
  void planAction(id, action, version, btn, { stamp });
}
/** The Changes box of a plan (ADR-0102): one compose box and "Send changes", opened under `anchor`. A second press
 *  focuses the box that is open. `after` runs when the engine took the text. */
function changesForm(anchor: HTMLElement, id: number, version: number, stamp: string | undefined, after: () => void): void {
  const open = anchor.querySelector<HTMLElement>(".pchanges");
  if (open) return void open.querySelector("textarea")?.focus();
  const form = document.createElement("form");
  form.className = "ireply pchanges";
  const uid = `pch-${id}-${anchor.querySelectorAll("form").length}`;
  form.replaceChildren(consoleFragment(`<label class="rfo" for="${uid}">${esc(tx("card.plan.changesLabel"))}</label>` +
    `<textarea id="${uid}" class="itx" rows="3" dir="auto" data-compose="send"></textarea>` +
    `<button class="run" type="submit" data-compose-submit>${esc(tx("card.plan.changesSend"))}</button>`));
  form.onsubmit = (ev) => {
    ev.preventDefault();
    const ta = form.querySelector("textarea")!;
    if (!ta.value.trim()) return ta.focus();
    void planAction(id, "changes", version, form.querySelector("button"), { stamp, text: ta.value.trim() }).then((ok) => {
      if (!ok) return;
      form.remove();
      after();
    });
  };
  anchor.appendChild(form);
  form.querySelector("textarea")!.focus();
}
/** A plan card action; resolves to whether the engine took it. */
function planAction(id: number, action: string, version: number, btn: Element | null, extra: { stamp?: string; text?: string } = {}): Promise<boolean> {
  return cardAct(btn, { kind: "plan", id, action, version, ...(extra.stamp ? { stamp: extra.stamp } : {}), ...(extra.text ? { text: extra.text } : {}) }).then((r) => {
      const d = (r.data ?? {}) as Any;
      const row = feedMsg("⋯ " + linesHtml(r.text), "me", null);
      // A done or busy plan (ADR-0034): the reply says why nothing started and offers Run anyway / Run after it.
      if (d.offer === "anyway" || d.offer === "after") {
        const offer: string = d.offer;
        const b = document.createElement("button");
        b.className = "chip";
        b.textContent = offer === "after" ? tx("threads.planAction.after") : tx("threads.planAction.anyway");
        b.onclick = () => void planAction(id, offer, version, b, extra);
        row.appendChild(b);
      }
      if (TH.open !== undefined) openThread(TH.open);
      loadPins();
      return r.ok;
  });
}

// ── Pinned — needs you (ADR-0065): on every tab, what only the operator can move ─────────────────
/** Rows the strip shows before "show all". */
const PIN_SHOWN = 5;
/** Unchanged items still re-render this often, so their ages stay true. */
const PIN_AGE_MS = 60_000;
const PIN = { items: [] as Any[], json: "", at: 0, all: false, seq: 0 };
/** Read the strip. It re-renders only when its items changed (or their ages are a minute old), and never
 *  under a busy or focused control — a rebuild would drop the busy state and let a second tap through. */
function loadPins(): void {
  const seq = ++PIN.seq;
  void fetch("/api/needs-you?_=" + Date.now(), { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (seq !== PIN.seq || !d || !Array.isArray(d.items)) return;
      const box = $("pins");
      if (box.querySelector(".busy")) return; // its action reloads the strip when it ends
      const json = JSON.stringify(d.items);
      const same = json === PIN.json;
      if (same && (box.contains(document.activeElement) || Date.now() - PIN.at < PIN_AGE_MS)) return;
      PIN.items = d.items;
      PIN.json = json;
      renderPins();
    })
    .catch(() => {});
}
function renderPins(): void {
  const box = $("pins");
  const items = PIN.items;
  PIN.at = Date.now();
  box.hidden = !items.length;
  if (!items.length) return box.replaceChildren();
  panelFrame(box, { key: "neo.pins.shut", head: "pinh", list: "pinl", title: tx("pins.title"), toggle: tx("pins.toggle"), count: items.length }, renderPins, (list) => {
    for (const it of PIN.all ? items : items.slice(0, PIN_SHOWN)) list.appendChild(pinRow(it, loadPins));
    if (items.length > PIN_SHOWN) {
      const m = document.createElement("button");
      m.type = "button";
      m.className = "chip pinmore";
      m.replaceChildren(consoleFragment(PIN.all ? esc(tx("pins.less")) : tx("pins.more", { n: ltr(items.length) })));
      m.onclick = () => ((PIN.all = !PIN.all), renderPins());
      list.appendChild(m);
    }
  });
}
/** One needs-you row (the strip and a project's "Needs you" section): kind, project, age, the one-line why,
 *  its action, and × to take it off the list. `after` runs once a hide is answered. */
function pinRow(it: Any, after: () => void): HTMLElement {
  const row = document.createElement("div");
  row.className = "pinr";
  row.replaceChildren(consoleFragment(`<div class="pw"><div class="pt"><strong>${iso(it.project ?? tx("pins.noProject"))}</strong>${needContext(it, tx(`pins.kind.${it.kind}`))}</div>` +
    `<div class="py" dir="auto" title="${esc(it.why)}">${esc(it.why)}</div></div>`));
  const a = document.createElement("button");
  a.type = "button";
  a.className = "pinact";
  a.textContent = tx(`pins.action.${it.action}`);
  a.onclick = () => pinAction(it, a);
  row.appendChild(a);
  const x = document.createElement("button");
  x.type = "button";
  x.className = "pinx";
  x.replaceChildren(consoleFragment(KILL_ICON));
  x.title = tx("pins.hide");
  x.setAttribute("aria-label", tx("pins.hide"));
  x.onclick = () => void act(x, "/api/pin", { ref: it.ref, state: "unpinned" }, tx("pins.hidden")).then(after);
  row.appendChild(x);
  return row;
}
/** A strip row's button (ADR-0071): Retry a failed todo stays one tap; a todo opens its own sheet; every
 *  other item opens itself — its full text and the actions it needs — never a page where it cannot be
 *  answered, and never a plan approved unread. */
function pinAction(it: Any, btn: HTMLElement): void {
  if (it.action === "retry" && it.todoId !== undefined) return void todoAct("retry", it.todoId, btn).then(loadPins);
  if (it.kind === "todo" && it.todoId !== undefined) return openTodo(it.todoId, btn);
  openItem(it.ref, btn);
}

// ── An opened item (ADR-0071): a decision, a plan or an attention item, in the one sheet ──────────
/** The item the sheet shows (ADR-0102): its ref, and every card subject it covers, so a `card` event can refresh it. */
const SHEET: { ref?: string; subjects: string[] } = { subjects: [] };
/** Open the sheet with focus on Close, never on Allow or Deny: an approval needs an explicit press. */
function showSheet(): void {
  if (sheet().open) return;
  sheet().showModal();
  $("tdclose").focus();
}
function itemSubjects(d: Any): string[] {
  if (d.type === "decision") return [`dec:${d.decision.id}`];
  if (d.type === "plan") return [`plan:${d.plan.id}`, ...(d.decisionId ? [`dec:${d.decisionId}`] : [])];
  return [`att:${d.attention.id}`, ...(d.linked ? itemSubjects(d.linked) : [])];
}
function openItem(ref: string, btn: Element | null, quiet = false): void {
  if (btn?.classList.contains("busy")) return;
  btn?.classList.add("busy");
  btn?.setAttribute("aria-busy", "true");
  void fetch(`/api/item?ref=${encodeURIComponent(ref)}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      // A refresh by an event ends here when the operator closed the sheet or moved on meanwhile: it never reopens it.
      if (quiet && (!sheet().open || SHEET.ref !== ref)) return;
      if (!d) {
        loadPins();
        if (!quiet) return toast(tx("item.notFound"), false);
        // Refreshed by an event and gone now: no button is left to press, and the page says why.
        $("tdbody").querySelectorAll(".acts").forEach((x) => x.remove());
        return $("tdbody").append(Object.assign(element("div", "rfo", tx("item.notFound")), { dir: "auto" }));
      }
      SHEET.ref = ref;
      SHEET.subjects = itemSubjects(d);
      renderItemSheet(d);
      showSheet();
    })
    .catch(() => toast(tx("toast.failed"), false))
    .finally(() => {
      btn?.classList.remove("busy");
      btn?.removeAttribute("aria-busy");
    });
}
function renderItemSheet(d: Any): void {
  const kind = d.type === "attention" ? "attention" : d.type === "plan" ? "plan" : d.decision.html !== undefined ? "escalation" : d.decision.kind === "alert" ? "alert" : "decision";
  const title = element("span", "tchip", tx(`pins.kind.${kind}`));
  title.id = "tdtitle";
  $("tdhead").replaceChildren(title);
  const body = $("tdbody");
  body.replaceChildren();
  // Once the item is answered, approved or dropped, the strip and the Queue's waiting rows reload and the sheet closes.
  const done = (): void => {
    void loadState();
    loadPins(); // the strip does not wait for /api/state
    if (sheet().open) sheet().close();
  };
  if (d.type === "decision") return void body.appendChild(decisionBlock(d.decision, done));
  if (d.type === "plan") return void body.appendChild(planBlock(d.plan, done));
  // An attention item: the project page's own renderer and buttons.
  const row = document.createElement("div");
  row.className = "tart";
  row.replaceChildren(consoleFragment(attentionItemHtml(d.attention, "", "")));
  body.appendChild(row);
  const note = document.createElement("div");
  note.className = "rfo";
  note.setAttribute("aria-live", "polite");
  body.appendChild(note);
  attentionButtons(d.attention, d.snoozeHours, row, row, (text) => (note.textContent = text), done);
  // A reminder about an open decision (decision_stale) carries the decision: answer it right here.
  if (d.linked) {
    const h = document.createElement("h4");
    h.textContent = tx("item.about");
    body.appendChild(h);
    body.appendChild(d.linked.type === "plan" ? planBlock(d.linked.plan, done) : decisionBlock(d.linked.decision, done));
  }
}
/** A decision: its full question, its card (ADR-0049), one button per option, and a reply box. An alert is
 *  acknowledged; a closed one shows its answer. */
function decisionBlock(dec: Any, done: () => void): HTMLElement {
  if (dec.html !== undefined) return escalationBlock(dec, done);
  const box = document.createElement("div");
  box.className = "itemb";
  box.dataset.subject = `dec:${dec.id}`;
  const meta = [dec.project ? iso(dec.project) : "", ltr(age(Date.now() - dec.createdAt))].filter(Boolean).join(" · ");
  box.replaceChildren(consoleFragment(`<h2 dir="auto">${esc(dec.question)}</h2><div class="rfo">${meta}</div>${decisionCardHtml(dec.spec)}`));
  if (!dec.answerable) {
    const fact = answerFactOf(dec, false);
    box.append(consoleFragment(`<div class="rfo who" dir="auto">${fact ? whoLineHtml(fact, tx, Date.now()) : tx("item.closed", { answer: iso(dec.answer ?? "") })}</div>`));
    return box;
  }
  const acts = document.createElement("div");
  acts.className = "acts";
  const button = (label: string, cls: string, onclick: (b: HTMLButtonElement) => void): void => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.dir = "auto";
    b.textContent = label;
    b.onclick = () => onclick(b);
    acts.appendChild(b);
  };
  const qs: Any[] = dec.spec?.questions ?? [];
  // A one-question, one-choice card (or plain options) answers with a tap.
  const oneTap = qs.length === 1 && !qs[0].multiSelect;
  if (dec.closedBy === "approval") {
    // A governor approval never gets here (it has its own block); a stale view without its html shows no reply box.
    // A deploy card's decision is answered on the project's deploy card: a link there, never a sheet with no way on.
    if (dec.deployCard && dec.project) {
      button(tx("item.openDeploy"), "chip", () => {
        sheet().close();
        tab("projects");
        enterDetail("vprojects");
        showProject(dec.project);
      });
    }
  } else if (dec.closedBy === "alert") {
    button(tx("pins.action.acknowledge"), "run", (b) => answerDecision(dec.id, { acknowledge: true }, b, done));
  } else if (!qs.length || oneTap) {
    const options: string[] = dec.options ?? qs[0]?.options ?? [];
    for (const label of options) button(label, "chip", (b) => answerDecision(dec.id, { answer: label }, b, done));
  } else {
    // Several questions, or a multi-select one: pick in each, then one Submit (joined as Telegram joins it).
    const form = document.createElement("form");
    form.className = "ipicks";
    form.replaceChildren(consoleFragment(qs
      .map(
        (q, i) =>
          `<fieldset><legend dir="auto">${esc(q.header ? `${q.header}: ${q.question}` : q.question)}</legend>` +
          (q.options as string[]).map((label, o) => `<label dir="auto"><input type="${q.multiSelect ? "checkbox" : "radio"}" name="q${i}" value="${o}"> ${esc(label)}</label>`).join("") +
          `</fieldset>`,
      )
      .join("") + `<button class="run" type="submit">${esc(tx("item.submit"))}</button>`));
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const picks = qs.map((_, i) => [...form.querySelectorAll<HTMLInputElement>(`input[name="q${i}"]:checked`)].map((x) => Number(x.value)));
      answerDecision(dec.id, { picks }, form.querySelector("button"), done);
    };
    box.appendChild(form);
  }
  if (dec.threadId !== undefined) {
    button(tx("todoDetail.openThread"), "chip", () => {
      sheet().close();
      tab("threads");
      enterDetail("vthreads");
      openThread(dec.threadId);
    });
  }
  // An ordinary question can be closed without an answer (order #1436); the engine refuses an approval and a plan card.
  if (dec.closedBy === "text") button(tx("waiting.dismiss"), "chip", (b) => dismissDecision(dec.id, b, done));
  box.appendChild(acts);
  if (dec.closedBy === "text") {
    const form = document.createElement("form");
    form.className = "ireply";
    form.replaceChildren(consoleFragment(`<label class="rfo" for="itans">${esc(tx("item.reply.label"))}</label>` +
      `<textarea id="itans" class="itx" rows="3" dir="auto" data-compose="send" placeholder="${esc(tx("item.reply.placeholder"))}"></textarea>` +
      `<button class="run" type="submit" data-compose-submit>${esc(tx("item.reply.send"))}</button>`));
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const ta = form.querySelector("textarea")!;
      if (!ta.value.trim()) return ta.focus();
      answerDecision(dec.id, { answer: ta.value }, form.querySelector("button"), done);
    };
    box.appendChild(form);
  }
  return box;
}
/** One card's last line when it is closed: who answered, how, and how long ago. Idempotent; the buttons go. */
function settleCard(el: HTMLElement, fact?: { action: string; text?: string; via: string; at: number }): void {
  el.querySelectorAll(".acts").forEach((x) => x.remove());
  el.querySelectorAll(".who").forEach((x) => x.remove());
  if (fact) el.append(consoleFragment(`<div class="rfo who" dir="auto">${whoLineHtml(fact, tx, Date.now())}</div>`));
}
/** Allow and Deny of one approval (ADR-0102): Allow first in the DOM, so it is on the right in Arabic. The engine
 *  decides; `after` gets the result (no `outcome` in its data: the engine did not answer, the buttons stay). */
function escalationActions(id: string, after: (r: ActResult) => void): HTMLElement {
  const acts = document.createElement("div");
  acts.className = "acts stick";
  for (const verdict of ["allow", "deny"] as const) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip " + (verdict === "allow" ? "ok" : "no");
    b.textContent = tx(`card.${verdict}`);
    b.onclick = () => void cardAct(b, { kind: "escalation", id, verdict }).then(after);
    acts.appendChild(b);
  }
  return acts;
}
/** A governor approval (ADR-0102): the sentence, the command as a code block, what Allow does, then Allow and Deny.
 *  Nothing waiting any more: one line and no buttons. Closed: who answered. */
function escalationBlock(dec: Any, done: () => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "itemb";
  box.dataset.subject = `dec:${dec.id}`;
  const meta = [dec.project ? iso(dec.project) : "", ltr(age(Date.now() - dec.createdAt))].filter(Boolean).join(" · ");
  box.replaceChildren(consoleFragment(`<h2 dir="auto">${esc(tx("card.approval"))}</h2><div class="rfo">${meta}</div><div class="escr" dir="auto">${formattedMessage(dec.html)}</div>`));
  enhanceCode(box);
  const state = escalationState(dec);
  if (state === "closed") {
    settleCard(box, answerFactOf(dec, true));
  } else if (state === "notWaiting") {
    box.append(Object.assign(element("div", "rfo", tx("card.notWaiting")), { dir: "auto" }));
  } else {
    box.append(Object.assign(element("div", "rfo", tx("card.allowHint")), { dir: "auto" }));
    box.appendChild(escalationActions(dec.id, (r) => ((r.data as Any)?.outcome === undefined ? loadPins() : done())));
  }
  return box;
}
/** Answer (or acknowledge) a decision: the engine's one answer path, then the strip reloads. */
function answerDecision(id: string, body: { answer?: string; acknowledge?: boolean; picks?: number[][] }, btn: Element | null, done: () => void): void {
  const answer = body.picks ? { picks: body.picks } : body.acknowledge ? { acknowledge: true } : { text: body.answer ?? "" };
  void cardAct(btn, { kind: "decision", id, answer }, tx("item.answered")).then((r) => {
    if (r.ok) done();
    else loadPins();
  });
}
/** A plan card: the plan rendered (the console's safe renderer, via /md-file, ADR-0046), a Download link
 *  to the same file, Approve & build and Drop — read first, decide after. */
function planBlock(pl: PlanCardView, done: () => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "itemb";
  const href = mdFileHref(pl.file, pl.exactPreview ? pl : undefined);
  box.replaceChildren(consoleFragment(`<h2 dir="auto">${esc(pl.title)}</h2><div class="rfo">${iso(pl.project)} · ${esc(tx(`threads.planState.${pl.state}`))} · ${ltr("v" + pl.version)}</div>` +
    `<div class="rfo"><a class="mdl" href="${esc(href)}" download dir="ltr">${esc(tx("item.plan.download"))}</a> <span dir="ltr">${esc(pl.path)}</span></div>` +
    `<div class="tmsg plandoc"><div class="tx" dir="auto">${esc(tx("item.plan.loading"))}</div></div><div class="acts stick"></div>`));
  const doc = box.querySelector<HTMLElement>(".plandoc .tx")!;
  const dl = box.querySelector<HTMLElement>("a.mdl")!;
  dl.hidden = true;
  const starts: HTMLButtonElement[] = [];
  const enableStarts = () => {
    if (pl.exactPreview) for (const b of starts) b.disabled = false;
  };
  void fetch(href + "&view=html", { cache: "no-store" })
    .then(async (r) => {
      if (r.ok) return r.json();
      const reason = await r.text();
      if (r.status === 413 && r.headers.get("x-neo-md-download") === "available") {
        dl.hidden = false;
        // The render cap is smaller than the download cap. Check that the
        // attachment still exists before enabling work on a download-only plan.
        let pending = false;
        dl.onclick = async event => {
          event.preventDefault();
          if (pending) return;
          pending = true;
          try {
            const response = await fetch(href, { cache: "no-store" });
            if (!response.ok || !response.headers.get("content-type")?.startsWith("text/markdown")) throw new Error();
            const file = await response.blob();
            if (!file.size || !box.isConnected) return;
            const link = document.createElement("a");
            link.href = URL.createObjectURL(file);
            link.download = pl.path.split("/").pop() || "plan.md";
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
            enableStarts();
          } catch {
            doc.textContent = tx("item.plan.missing", { reason: tx("toast.failed") });
          } finally { pending = false; }
        };
      }
      throw new Error(reason);
    })
    .then((v: Any) => {
      if (typeof v?.html !== "string" || !v.html.trim()) throw new Error();
      doc.replaceChildren(consoleFragment(formattedMessage(v.html)));
      enhanceCode(doc);
      dl.hidden = false;
      enableStarts();
    })
    .catch((e: unknown) => {
      doc.textContent = tx("item.plan.missing", { reason: e instanceof Error ? e.message : "" });
    });
  const acts = box.querySelector<HTMLElement>(".acts")!;
  const button = (label: string, cls: string, onclick: (b: HTMLButtonElement) => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.onclick = () => onclick(b);
    acts.appendChild(b);
    return b;
  };
  box.dataset.subject = `plan:${pl.id}`;
  const actions = pl.actions;
  const label = (a: string): string => tx(`threads.planAction.${a}`);
  const take = (a: string) => (b: HTMLButtonElement): void => void planAction(pl.id, a, pl.version, b, { stamp: pl.stamp }).then((ok) => ok && done());
  const review = (action: "review" | "adopt", b: HTMLButtonElement): void => {
    void planAction(pl.id, action, pl.version, b, { stamp: pl.stamp }).then(ok => {
      const ref = `plan:${pl.id}`;
      if (ok && sheet().open && SHEET.subjects.includes(ref)) openItem(ref, null);
    });
  };
  const waitForPreview = (b: HTMLButtonElement) => {
    b.disabled = true;
    starts.push(b);
  };
  if (actions.includes("approve")) waitForPreview(button(label("approve"), "run", take("approve")));
  for (const a of ["execute", "anyway", "after"] as const) if (actions.includes(a)) waitForPreview(button(label(a), "chip", take(a)));
  if (actions.includes("done")) button(label("done"), "chip", take("done"));
  if (actions.includes("changes")) button(label("changes"), "chip", () => changesForm(box, pl.id, pl.version, pl.stamp, done));
  if (actions.includes("stop")) {
    button(label("stop"), "chip no", (b) => {
      if (confirm(tx("card.plan.confirmStop"))) take("stop")(b);
    });
  }
  if (actions.includes("drop")) {
    button(label("drop"), "chip", (b) => {
      if (confirm(tx("item.plan.confirmDrop"))) take("drop")(b);
    });
  }
  if (actions.includes("dismiss")) {
    button(label("dismiss"), "chip", (b) => {
      if (confirm(tx("item.plan.confirmDismiss"))) take("dismiss")(b);
    });
  }
  if (actions.includes("adopt")) {
    button(label("adopt"), "chip", (b) => {
      if (confirm(tx("item.plan.confirmAdopt"))) review("adopt", b);
    });
  }
  if (pl.requestReview) button(label("review"), "chip", b => review("review", b));
  if (!pl.exactPreview && starts.length) acts.before(element("div", "rfo", tx("item.plan.reviewRequired")));
  return box;
}

// ── Todo detail (ADR-0065): a tap on any todo row opens it ───────────────────────────────────────
/** One todo row: a button (one tap target) with its lead, #id, size chip (ADR-0072) and summary. */
function todoRowHtml(x: Any, lead: string): string {
  return (
    `<button class="qrow" type="button" data-act="todo-open" data-id="${esc(x.id)}" aria-label="${esc(tx("todoDetail.open", { id: x.id }))}: ${esc(x.title)}">` +
    `${lead}${ltr("#" + x.id)}${sizeChipHtml(x, FMT)}<span class="qt" dir="auto">${esc(x.title)}</span><span class="car" aria-hidden="true">›</span></button>`
  );
}
function sheet(): HTMLDialogElement {
  return $("tdsheet") as HTMLDialogElement;
}
function openTodo(id: number, btn: Element | null): void {
  if (btn?.classList.contains("busy")) return;
  btn?.classList.add("busy");
  btn?.setAttribute("aria-busy", "true");
  void fetch(`/api/todo/${encodeURIComponent(String(id))}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d) return toast(tx("todoDetail.notFound"), false);
      SHEET.ref = undefined;
      SHEET.subjects = [];
      renderTodoSheet(d);
      showSheet();
    })
    .catch(() => toast(tx("toast.failed"), false))
    .finally(() => {
      btn?.classList.remove("busy");
      btn?.removeAttribute("aria-busy");
    });
}
/** The last check of a todo: its result, the commit and policy it rests on (shas stay left-to-right), and each
 *  piece of evidence with its output behind a tap. The engine never sends private (held-out) evidence. */
function verificationHtml(v: Any): string {
  const ev = (v.evidence as Any[])
    .map((e) => {
      const meta = [
        esc(tx(e.ok ? "todoDetail.evidenceOk" : "todoDetail.evidenceFail")),
        ...(e.exit !== undefined && e.exit !== null ? [tx("todoDetail.evidenceExit", { code: ltr(e.exit) })] : []),
        ...(e.durationMs !== undefined ? [tx("todoDetail.evidenceTime", { ms: ltr(e.durationMs) })] : []),
      ].join(" · ");
      const out = e.excerpt ? `<details class="rfo"><summary>${esc(tx("todoDetail.excerpt"))}</summary><pre dir="ltr">${esc(e.excerpt)}</pre></details>` : "";
      return `<div class="rfo" dir="auto">${iso(e.name)} · ${meta}${e.note ? " · " + iso(e.note) : ""}</div>${out}`;
    })
    .join("");
  return (
    `<h4>${esc(tx("todoDetail.verification"))}</h4>` +
    `<div class="rfo">${esc(tx(`todoDetail.resultName.${v.result}`))} · ${esc(tx("todoDetail.checkHead"))} ${ltr(String(v.headSha).slice(0, HASH_SHOWN))}` +
    (v.policyHash ? ` · ${esc(tx("todoDetail.checkPolicy"))} ${ltr(String(v.policyHash).slice(0, HASH_SHOWN))}` : "") +
    ` · ${esc(tx("todoDetail.checkEnv"))} ${ltr(v.envId)}</div>` +
    (ev ? `<h4>${esc(tx("todoDetail.evidence"))}</h4>${ev}` : "")
  );
}
function renderTodoSheet(d: Any): void {
  const now = Date.now();
  const when = (at?: number): string => (at ? `${ltr(stamp(at))} · ${tx("todoDetail.ago", { age: ltr(age(now - at)) })}` : "");
  $("tdhead").replaceChildren(ltrNode("#" + d.id), " ", element("span", "tchip", tx(`todoDetail.status.${d.status}`)));
  const rows: Array<[string, string]> = [
    ["todoDetail.project", iso(d.project)],
    ["todoDetail.lane", d.lane === "side" ? tx(d.customer ? "todoDetail.laneCustomer" : "todoDetail.laneSide", { kind: iso(tx(`queue.kind.${d.kind}`)) }) : esc(tx("todoDetail.laneMain"))],
    ["todoDetail.state", esc(tx(`todoDetail.status.${d.status}`)) + (d.position ? " · " + tx("todoDetail.position", { pos: ltr(d.position) }) : "")],
    ["todoDetail.size", sizeRowHtml(d, FMT)],
    ["todoDetail.created", when(d.createdAt)],
  ];
  if (d.startedAt) rows.push(["todoDetail.started", when(d.startedAt)]);
  if (d.endedAt) rows.push(["todoDetail.ended", when(d.endedAt)]);
  if (d.attempts) rows.push(["todoDetail.attempts", ltr(d.attempts)]);
  if (d.failure) rows.push(["todoDetail.failure", ltr(d.failure)]);
  // Verification (ADR-0085, spec 7.3): the kind of work, the verdict, the claim, the last check.
  if (d.workKind) rows.push(["todoDetail.workKind", esc(tx(`todoDetail.workKindName.${d.workKind}`))]);
  if (d.verdict) rows.push(["todoDetail.verdict", esc(tx(`todoDetail.verdictName.${d.verdict}`)) + (d.verdictReason ? " — " + iso(d.verdictReason) : "")]);
  if (d.claim) rows.push(["todoDetail.claim", esc(tx(`todoDetail.verdictName.${d.claim.status}`)) + " — " + iso(d.claim.summary)]);
  // Find the bug (WCCA W2 §8.3): the newest cause and the incident this todo works on.
  if (d.cause) {
    const c = d.cause;
    const where = c.file ? ltr(`${c.file}:${c.line}`) + (c.causeProject ? " · " + tx("todoDetail.causeProject", { project: iso(c.causeProject) }) : "") : "";
    rows.push(["todoDetail.cause", [esc(tx(`todoDetail.causeStatus.${c.status}`)), tx("todoDetail.causeRevision", { rev: ltr(c.revision) }), where, c.condition ? iso(c.condition) : ""].filter(Boolean).join(" · ")]);
  }
  if (d.pr) rows.push(["todoDetail.pr", todoPrHtml(d.pr, FMT)]);
  if (d.incident) rows.push(["todoDetail.incident", ltr("#" + d.incident.id) + " · " + esc(tx(`todoDetail.incidentState.${d.incident.state}`))]);
  let h = `<h2 id="tdtitle" dir="auto">${esc(d.title)}</h2><dl>${rows.map(([k, v]) => `<dt>${esc(tx(k))}</dt><dd>${v}</dd>`).join("")}</dl>`;
  if (d.result) h += `<h4>${esc(tx("todoDetail.result"))}</h4><pre dir="auto">${esc(d.result)}</pre>`;
  if ((d.attention ?? []).length) h += `<h4>${esc(tx("todoDetail.items"))}</h4>` + (d.attention as Any[]).map((a) => `<div class="rfo" dir="auto">${ltr("#" + a.id)} ${esc(a.title)}</div>`).join("");
  if (d.verification) h += verificationHtml(d.verification);
  if ((d.acceptance ?? []).length) {
    h += `<h4>${esc(tx("todoDetail.acceptance"))}</h4>` + (d.acceptance as Any[]).map((a) => `<div class="rfo" dir="auto">${a.passed ? "✓" : "○"} ${a.i18n ? tx(a.i18n.key, { branch: ltr(a.i18n.params.branch), todo: ltr(a.i18n.params.todo) }) : iso(a.text)} · ${esc(tx(`todoDetail.acceptKind.${a.kind}`))} · ${esc(tx(a.passed ? "todoDetail.acceptDone" : "todoDetail.acceptOpen"))}</div>`).join("");
  }
  h += `<details><summary>${esc(tx("todoDetail.brief"))}</summary><pre dir="auto">${esc(d.brief)}</pre></details><div class="acts" id="tdacts"></div>`;
  $("tdbody").replaceChildren(consoleFragment(h));
  const acts = $("tdacts");
  const button = (label: string, cls: string, onclick: (b: HTMLButtonElement) => void): void => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + cls;
    b.textContent = label;
    b.onclick = () => onclick(b);
    acts.appendChild(b);
  };
  for (const a of d.actions as string[]) {
    const label = a === "retry" ? tx(d.status === "running" ? "queue.resumeNow" : "queue.retry") : a === "up" ? tx("queue.moveUp") : tx("queue.cancel");
    button(label, a === "cancel" ? " no" : "", (b) => {
      if (a === "cancel" && !confirm(tx("queue.confirmCancel", { id: d.id }))) return;
      void todoAct(a, d.id, b).then((r) => r.ok && (loadPins(), openTodo(d.id, null)));
    });
  }
  if (d.threadId !== undefined) {
    button(tx("todoDetail.openThread"), "", () => {
      sheet().close();
      tab("threads");
      enterDetail("vthreads");
      openThread(d.threadId);
    });
  }
  button(tx(d.pinned ? "pins.unpin" : "pins.pin"), "", (b) => void act(b, "/api/pin", { ref: `todo:${d.id}`, state: d.pinned ? null : "pinned" }, tx(d.pinned ? "pins.unpinned" : "pins.pinned")).then(() => (loadPins(), openTodo(d.id, null))));
}
$("tdclose").onclick = () => sheet().close();
// A tap on the backdrop (outside the sheet's box) closes it.
sheet().addEventListener("click", (ev) => {
  if (ev.target === sheet()) sheet().close();
});
// ADR-0071: on a phone the keyboard takes half the screen. The sheet's height follows the visual viewport
// (--app-h, CSS); once the keyboard has opened, a focused field is scrolled back into view.
sheet().addEventListener("focusin", (ev) => {
  const el = ev.target as HTMLElement;
  if (!el.matches("textarea,input")) return;
  setTimeout(() => el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "instant" : "smooth" }), 300);
});

// ── History (ADR-0067): search past work, remember a fact, forget an entry ───────────────────────
const historyPanel = mountHistory({
  fmt: FMT,
  $,
  act,
  toast,
  enhance: enhanceCode,
});

// ── Wiring ──────────────────────────────────────────────────────────────────────────────────
document.addEventListener("click", (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-act],[data-v]");
  if (!el) return;
  if (el.dataset.v) {
    tab(el.dataset.v);
    if (el.dataset.v === "activity") clearFilter();
    return;
  }
  const id = el.dataset.id ?? "";
  switch (el.dataset.act) {
    case "clear-filter":
      return clearFilter();
    case "create-loop":
      return submitLoop(el);
    case "inbox-agent":
      return inboxDraft(id, "instr", el);
    case "inbox-redraft":
      return inboxDraft(id, "notes", el);
    case "inbox-send":
      return sendReply(id, el);
    case "inbox-delete":
      return deleteInbox(id);
    case "dismiss-waiting":
      return dismissDecision(id, el, () => (void loadState(), loadPins()));
    case "thread-project":
      TH.project = el.dataset.project ?? "";
      document.querySelectorAll(".tp").forEach((x) => x.classList.toggle("on", x === el));
      return loadThreads(true);
    case "threads-older":
      return loadThreads(false);
    case "thread-open":
      enterDetail("vthreads");
      return openThread(Number(id));
    case "thread-older":
      return olderMessages();
    case "plan":
      return planPress(Number(id), el.dataset.action ?? "", Number(el.dataset.version), el);
    case "thread-close":
      return closeThread(Number(id), el);
    case "todo-open":
      return openTodo(Number(id), el);
    case "history-forget":
      return historyPanel.forget(el.dataset.ref ?? "");
    case "deploy-answer":
      return deployAnswer(el);
    case "host-ack":
      return hostAck(el);
    case "cs-open":
      return openChangeset(Number(id));
    case "cs-answer":
      return csAnswer(el);
    case "cs-cancel":
      return csCancel(el);
    case "catalog-answer":
      return catalogAnswer(el);
    case "compat-check":
      return compatCheck(el);
    case "memory-tidy":
      return memoryTidy(el);
    case "memory-forget":
      return memoryForget(el);
    case "project-open":
      enterDetail("vprojects");
      return showProject(el.closest<HTMLElement>("[data-project]")!.dataset.project!);
    case "project-next": {
      const ref = el.dataset.ref!;
      if (ref.startsWith("todo:")) return openTodo(Number(ref.slice(5)), el);
      return openItem(ref, el);
    }
    case "project-thread":
      tab("threads");
      enterDetail("vthreads");
      return openThread(Number(id));
    case "back":
      return back();
  }
});
$("open-project").onclick = openProject;
$("menu").onclick = () => setDrawer(!document.querySelector(".app")!.classList.contains("drawer-open"), true);
$("scrim").onclick = () => closeDrawer();
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && document.querySelector(".app")!.classList.contains("drawer-open")) closeDrawer();
});
// Back to a wide screen: the sidebar is a column again, never a stuck-open drawer.
MEDIUM.addEventListener("change", () => setDrawer(false, false));
window.addEventListener("popstate", () => {
  leaveDetail();
  const v = popDetail(history.state, detailView());
  if (v) $(v).classList.add("detail");
});
// A detail entry that survived a reload names a view no longer in detail: clear it.
if (staleOnLoad(history.state)) history.replaceState(null, "");
setDrawer(false, false);
fitViewport();
$("lang").onclick = () => {
  // The other language, remembered in a cookie the server reads to render the page's lang/dir.
  document.cookie = `neo_lang=${root.lang === "ar" ? "en" : "ar"}; path=/; max-age=31536000; samesite=lax`;
  location.reload();
};

// The installable console (ADR-0022): the shell-only service worker, registered only where browsers
// allow it. A failed registration is logged and ignored — the console never depends on the worker.
if (isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((err) => console.warn("service worker registration failed", err));
}
// The install chip follows installMode(): the browser's own prompt where it offers one, the iOS share
// hint on iPhone/iPad, nothing once installed or dismissed.
type InstallPrompt = Event & { prompt(): Promise<unknown> };
let installPrompt: InstallPrompt | null = null;
function installDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_DISMISSED_KEY) === "1";
  } catch {
    return false; // storage blocked: offer it again, never break the page
  }
}
function renderInstall(): void {
  const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as Any).standalone === true;
  const mode = installMode({ standalone, prompt: installPrompt !== null, ios: isIos(navigator.userAgent, navigator.maxTouchPoints), dismissed: installDismissed() });
  $("install").hidden = mode === "none";
  $("install").dataset.mode = mode;
  if (mode === "none") $("ioshint").hidden = true;
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); // keep it for the chip instead of the browser's own banner
  installPrompt = e as InstallPrompt;
  renderInstall();
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  renderInstall();
});
$("install").onclick = () => {
  if ($("install").dataset.mode === "ios-hint") {
    $("ioshint").hidden = false;
    return;
  }
  const p = installPrompt;
  installPrompt = null; // a prompt event is single-use
  renderInstall();
  if (p) void p.prompt().catch((err) => console.warn("install prompt failed", err));
};
$("ioshint-x").onclick = () => {
  try {
    localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
  } catch {
    // storage blocked: the hint just closes for this page
  }
  $("ioshint").hidden = true;
  renderInstall();
};
renderInstall();
($("tform") as HTMLFormElement).onsubmit = (ev) => {
  ev.preventDefault();
  const id = TH.open;
  if (id === undefined || $("tform").hidden) return;
  // The composer inside a thread names it, so the message joins that thread (spec §4.1 rule 2).
  const draft = drafts.get(id);
  const typed = threadInput.value;
  void threadComposer.send(typed).then((sent) => {
    if (!sent) return; // refused: the text and the chips stay
    const unchanged = drafts.get(id) === draft;
    if (unchanged) drafts.delete(id);
    if (TH.open !== id) return;
    appendThreadLine({ role: "user", content: sent.body.text, at: Date.now() }, ownLine(sent.body.text, sent.names));
    if (unchanged && threadInput.value === typed) clearBox(threadInput);
  });
};

/** A card changed on any surface (spec §6.3): refresh the strip, the open sheet, the inbox or the running strip, and
 *  every element that carries the subject. A closed card loses its buttons and shows who answered; a changed one takes
 *  its new stamp. Idempotent: the console's own press has drawn the same already. */
function onCardChange(change: Any): void {
  if (!change || typeof change.subject !== "string") return;
  const fx = cardEffects(change);
  if (fx.pins) {
    loadPins();
    if ($("vprojects").classList.contains("on")) loadProjects();
  }
  if (fx.inbox) void loadInbox();
  if (fx.running) void loadState();
  if (sheet().open && SHEET.ref && SHEET.subjects.includes(change.subject)) openItem(SHEET.ref, null, true);
  if (change.event === "changed" && typeof change.stamp === "string") applyStamp(change.subject, change.stamp);
  if (change.subject.startsWith("plan:") && TH.open !== undefined) openThread(TH.open);
  if (change.event !== "answered" && change.event !== "closed") return;
  for (const el of subjectEls(change.subject)) {
    if (el.closest("dialog")) continue; // the sheet was re-read above
    if (el.tagName === "BUTTON") el.remove();
    else if (el.classList.contains("escc")) settleCard(el, change.answer);
  }
}

const es = new EventSource(`/stream?recent=${FIRST_FEED_ROWS}`);
// Thread events are live only (never replayed): after a reconnect, re-read the list so changes made
// during the gap show.
let streamOpened = false;
es.onopen = () => {
  if (streamOpened && TH.started) loadThreads(true);
  streamOpened = true;
};
es.onmessage = ev => receiveFeed(JSON.parse(ev.data), Number(ev.lastEventId) || undefined);
type ReplayRow = { id: number; e: Any };
es.addEventListener("recent", ev => {
  const { before, rows } = JSON.parse((ev as MessageEvent).data) as { before: number; rows: ReplayRow[] };
  for (const { id, e } of rows) receiveFeed(e, id);
  earlierFeed(before);
});

function earlierFeed(before: number): void {
  // A finite response on its own connection. A gap here must never reconnect the live stream.
  const earlier = new EventSource(`/api/feed?before=${before}`);
  const rows: ReplayRow[] = [];
  function draw() {
    feedScroll.preserve(() => {
      const until = performance.now() + HISTORY_FRAME_MS;
      let n = 0;
      replayingEarlier = true;
      try {
        do {
          const { id, e } = rows[n++]!;
          receiveFeed(e, id, true);
        } while (n < rows.length && performance.now() < until);
      } finally {
        replayingEarlier = false;
      }
      rows.splice(0, n);
    });
    if (rows.length) requestAnimationFrame(draw);
  }
  earlier.onmessage = event => {
    rows.push({ id: Number(event.lastEventId), e: JSON.parse(event.data) });
    if (rows.length === 1) requestAnimationFrame(draw);
  };
  earlier.addEventListener("end", () => earlier.close());
  earlier.onerror = () => {
    earlier.close();
    toast(tx("feed.earlierFailed"), false);
  };
}

function receiveFeed(e: Any, id?: number, earlier = false): void {
  // Open threads read their own history. Only live arrivals may extend the current thread.
  if (e.type === "message") {
    // The body takes its direction from its own text (an English line in the Arabic UI stays LTR).
    feedMsg((e.project ? `<span class="ptag">${esc(e.project)}</span>` : "") + `<div class="tx" dir="auto">${formattedMessage(e.text)}</div>`, "out", e.project, e.tone, e.at, id);
    if (!earlier && e.threadId !== undefined && e.threadId === TH.open) appendThreadLine({ role: "assistant", project: e.project, at: e.at ?? Date.now(), tone: e.tone }, e.text);
  } else if (e.type === "echo") {
    feedMsg(ownRow(ownLine(e.text, [])), "me", filterProject, undefined, e.at, id);
    if (!earlier && e.threadId !== undefined && e.threadId === TH.open) appendThreadLine({ role: "user", content: e.text, at: e.at ?? Date.now() });
  } else if (e.type === "notice") feedMsg("⋯ " + esc(e.text), "me", filterProject, undefined, e.at, id);
  else if (e.type === "projects") void loadState();
  else if (e.type === "attention") renderAttention(e, id);
  else if (e.type === "card") onCardChange(e.change);
  else if (e.type === "history_forget") {
    // `/forget` typed here (ADR-0067): the entry, then a link to it in the History tab, whose Forget button
    // asks for the reason and confirms.
    feedMsg(`<div class="tx" dir="auto">${formattedMessage(e.text)}</div><div class="rfo">${esc(tx("history.forgetInTab"))} <a href="#history=${encodeURIComponent(e.ref)}">${ltr(e.ref)}</a></div>`, "out", null, undefined, e.at, id);
  }
  else if (e.type === "sdk") {
    S.sdk = e.sdk;
    renderSdk();
  } else if (e.type === "thread") onThreadEvent(e);
  else if (e.type === "escalation") {
    const c = document.createElement("div") as FeedNode;
    c.className = "escc";
    // The server renders the reason (a shell command as a code block); an older daemon sends text only.
    c.replaceChildren(consoleFragment("⚠ " + (e.html == null ? esc(e.reason) : formattedMessage(e.html)) + stampOf(e.at ?? Date.now())));
    enhanceCode(c);
    c.dataset.subject = `dec:${e.id}`;
    // The engine answered (decided, or already gone): the buttons become the who line. Else the card stays for another tap.
    c.appendChild(escalationActions(e.id, (r) => {
      const d = (r.data ?? {}) as Any;
      if (d.outcome === undefined) return;
      settleCard(c, d.answer);
      if (!d.answer) c.append(Object.assign(element("div", "rfo who", r.text), { dir: "auto" }));
    }));
    pushFeed(c, "esc", null, id); // no tab switch: an approval from any session must not move the operator off their tab
  } else if (e.type === "file") {
    const d = document.createElement("div") as FeedNode;
    d.className = "row out";
    d.append("📎 ", fileLabel(e.name, e.url));
    const time = stampParts(e.at ?? Date.now(), Date.now(), root.lang);
    if (time) {
      const node = element("time", "ts");
      node.dateTime = time.instant;
      node.title = tx("time.at", { when: time.full });
      node.append(ltrNode(time.stamp));
      d.append(node);
    }
    pushFeed(d, "out", e.project, id);
  }
}

applyStatic();
renderSdk();
$("who").textContent = tx("pj.loading");
const composeView = composerView();
threadComposer.connect(composeView);
main.connect(composeView, sent => feedMsg(ownRow(ownLine(sent.body.text, sent.names)), "me", filterProject, undefined, undefined, sent.feedId));
const fontSheet = document.getElementById("console-fonts") as HTMLLinkElement | null;
if (fontSheet) {
  const fonts = () => { if (fontSheet.dataset.href) fontSheet.href = fontSheet.dataset.href; };
  if (document.readyState === "complete") fonts();
  else window.addEventListener("load", fonts, { once: true });
}
void loadState();
void loadInbox();
openFromHash();
void reviewShare();
window.addEventListener("hashchange", openFromHash);
setInterval(() => {
  void loadState();
  void loadInbox();
  if ($("vprojects").classList.contains("on")) loadProjects(); // the list only: a project's view reads git
}, POLL_MS);
