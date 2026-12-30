// The console's rich feed in the browser (spec 2026-10-07, ADR-0025): code blocks highlighted lazily
// with a copy button, rows coloured by tone, code and tables LTR in the Arabic UI. The highlighter is
// pure (web/code-blocks.ts); the DOM wiring and the stylesheet are checked at source level.
import { test, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { COLLAPSE_LINES, HIGHLIGHT_MAX, highlightHtml, lineCount, resolveLang, shouldCollapse } from "../src/frontends/web/code-blocks";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const WEB = join(import.meta.dir, "../src/frontends/web");
const APP = readFileSync(join(WEB, "app.ts"), "utf8");
const CODE = readFileSync(join(WEB, "code-blocks.ts"), "utf8");
const CSS = readFileSync(join(WEB, "index.html"), "utf8").match(/<style>([\s\S]*?)<\/style>/)![1]!;

test("resolveLang: fence names and aliases map to a registered language; unknown → undefined", () => {
  expect(resolveLang("bash")).toBe("bash");
  expect(resolveLang("sh")).toBe("bash");
  expect(resolveLang("ts")).toBe("typescript");
  expect(resolveLang("tsx")).toBe("typescript");
  expect(resolveLang("yml")).toBe("yaml");
  expect(resolveLang("html")).toBe("xml");
  expect(resolveLang("diff")).toBe("diff");
  expect(resolveLang("Dockerfile")).toBe("dockerfile");
  expect(resolveLang("")).toBeUndefined();
  expect(resolveLang("cobol")).toBeUndefined();
  expect(resolveLang("constructor")).toBeUndefined();
  expect(resolveLang("__proto__")).toBeUndefined();
});

test("highlightHtml: token spans over escaped text; diff lines get addition/deletion classes", async () => {
  const sh = await highlightHtml('echo "<x>" # note', "bash");
  expect(sh).toContain('<span class="hljs-built_in">echo</span>');
  expect(sh).toContain("&lt;x&gt;");
  expect(sh).toContain('<span class="hljs-comment"># note</span>');
  expect(sh).not.toContain("<x>");
  const diff = await highlightHtml("-old\n+new", "diff");
  expect(diff).toContain('<span class="hljs-deletion">-old</span>');
  expect(diff).toContain('<span class="hljs-addition">+new</span>');
});

test("highlightHtml: no language, an unknown one, or an oversized block → undefined (stays plain)", async () => {
  expect(await highlightHtml("x", "")).toBeUndefined();
  expect(await highlightHtml("x", "cobol")).toBeUndefined();
  expect(await highlightHtml("a".repeat(HIGHLIGHT_MAX + 1), "bash")).toBeUndefined();
});

test("lazy: blocks are highlighted only when they scroll into view, once, then unobserved", () => {
  expect(CODE).toContain("new IntersectionObserver(");
  expect(CODE).toMatch(/unobserve\(/);
  expect(CODE).toContain("dataset.hl"); // a block is enhanced once
  // The feed, the open thread and an escalation card all hand their new nodes to the enhancer.
  expect(APP).toContain("enhanceCode(d)");
  expect(APP).toContain('enhanceCode($("tbody"))');
  expect(APP).toContain("enhanceCode(c)");
});

test("copy button: catalogue labels in EN and AR, clipboard with feedback, one delegated listener", () => {
  for (const cat of [en, ar] as Array<Record<string, any>>) {
    expect(cat.code.copy).toBeTruthy();
    expect(cat.code.copied).toBeTruthy();
    expect(cat.code.copyFailed).toBeTruthy();
  }
  expect(en.code.copy).not.toBe(ar.code.copy);
  expect(CODE).toContain("navigator.clipboard");
  expect(CODE).toContain('done("code.copied")');
  expect(CODE).toContain('done("code.copyFailed")');
  expect(CODE).toMatch(/addEventListener\("click"/);
});

test("rows carry their tone; thread history and escalations use the server's HTML", () => {
  expect(APP).toContain('(tone ? ` tone-${tone}` : "")'); // feed rows
  expect(APP).toContain('"out", e.project, e.tone, e.at, id)');
  expect(APP).toContain("formattedMessage(html ?? m.html ?? linesHtml(m.content))"); // thread history (own text line by line, ADR-0033)
  expect(APP).toContain("e.html == null ? esc(e.reason) : formattedMessage(e.html)"); // escalation card
});

test("tones, syntax and diff colours exist in both themes", () => {
  for (const t of ["tool", "result", "error", "warn", "done", "approval", "info"]) expect(CSS).toContain(`.tone-${t}`);
  for (const v of ["--syn-kw", "--syn-str", "--syn-com", "--syn-num", "--syn-fn", "--syn-add", "--syn-del"]) {
    expect(CSS.match(new RegExp(`${v}:`, "g"))?.length).toBe(2); // dark + light
  }
  expect(CSS).toContain(".hljs-addition");
  expect(CSS).toContain(".hljs-deletion");
});

test("RTL: code, tables and the copy button stay LTR inside the Arabic UI", () => {
  expect(CSS).toMatch(/pre\.code\{[^}]*direction:ltr/);
  expect(CSS).toMatch(/\.tbl\{[^}]*direction:ltr/);
  expect(CSS).toMatch(/\.tbl\{[^}]*overflow-x:auto/);
  expect(CSS).toContain("table.md td.num");
});

// Playwright (2026-10-07): an English line in the Arabic UI showed its full stop on the wrong side,
// and code inside a block still wore the inline-code box (.row.out code outranked pre.code code).
test("a feed message body has its own direction (dir=auto), apart from the project tag", () => {
  expect(APP).toContain('<div class="tx" dir="auto">${formattedMessage(e.text)}</div>');
  expect(CSS).toMatch(/\.row\.out \.ptag\{[^}]*float:inline-start/);
});

test("code inside a block never wears the inline-code box", () => {
  expect(CSS).toMatch(/\.row\.out pre\.code>code,[^{]*\{[^}]*border:0/);
  expect(CSS).toContain(".row.out code,.tmsg .tx code{"); // inline code looks the same in thread history
});

test("collapse: a block over COLLAPSE_LINES lines starts folded; shorter blocks never fold", () => {
  expect(lineCount("a")).toBe(1);
  expect(lineCount("a\nb\n")).toBe(2); // a trailing newline is not a line
  expect(shouldCollapse(Array(COLLAPSE_LINES).fill("x").join("\n"))).toBe(false);
  expect(shouldCollapse(Array(COLLAPSE_LINES + 1).fill("x").join("\n"))).toBe(true);
});

test("collapse toggle: catalogue labels in EN and AR with the line count, aria-expanded, one listener", () => {
  for (const cat of [en, ar] as Array<Record<string, any>>) {
    expect(cat.code.expand).toContain("{{count}}");
    expect(cat.code.collapse).toBeTruthy();
  }
  expect(en.code.collapse).not.toBe(ar.code.collapse);
  expect(CODE).toContain('"aria-expanded"');
  expect(CODE).toContain('closest?.<HTMLButtonElement>("button.more")');
  // The toggle sits after the LTR code wrapper, so it follows the message body's own direction.
  expect(CODE).toContain("wrap.after(m)");
  // Folded: a fixed height with a fade, still scrolling sideways; unfolded: the whole block.
  expect(CSS).toMatch(/\.cbw\.clp pre\.code\{[^}]*max-height:[^}]*overflow-y:hidden/);
  expect(CSS).toMatch(/\.cbw\.clp::after\{[^}]*pointer-events:none/); // the fade never eats a tap
  expect(CSS).toContain(".more{");
});

test("a pruned feed row releases its code blocks from the observer; copy feedback timers do not stack", () => {
  expect(CODE).toContain("forget(root");
  expect(APP).toContain("code.forget(o!)");
  expect(CODE).toContain("clearTimeout(");
});

test("console modules avoid direct HTML insertion", () => {
  for (const file of readdirSync(WEB).filter(name => name.endsWith(".ts"))) {
    expect(readFileSync(join(WEB, file), "utf8")).not.toMatch(/\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  }
  expect(APP).toContain("formattedMessage(dec.html)");
  expect(APP).toContain("formattedMessage(v.html)");
});
