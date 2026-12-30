# The console renders worker output from GFM tokens, server-side, in one renderer

**Status:** accepted (2026-10-07) · extends ADR-0017 (the bundled console). (0024 is reserved by the
security-checks branch.)

Worker output reached the console as hand-parsed Markdown. Engine step lines that carry shell
commands were parsed as prose, and thread history was not formatted at all. We keep **one** renderer,
`mdToHtml` in src/engine/format.ts, but it now parses with `marked`'s GFM lexer and walks the tokens
itself for two targets (web, Telegram). A small seam, `feedLine()`, classifies the engine's own step
lines and renders their payload as code. The server renders once; the browser only highlights
visible code blocks (highlight.js core + a few languages) and adds copy buttons.

## Considered options
- **Keep extending the regex parser.** Rejected: lists, nesting, alignment and escaping rules are
  exactly what a maintained GFM lexer already gets right.
- **marked's own HTML renderer + a sanitizer (DOMPurify).** Rejected: marked passes raw HTML through
  by design. Rendering the tokens ourselves means the only tags in the output are ones we emit, so it
  is safe by construction, and the same walk produces the Telegram subset.
- **Render Markdown in the browser.** Rejected: thread history, the live feed and escalations would
  each need it. The server already renders feed lines once, and Telegram shares the module.
- **Highlight on the server (shiki/highlight.js in Bun).** Rejected: highlighting every line of a long
  history costs CPU and bytes for blocks nobody scrolls to. Lazy client highlighting is cheaper.
- **Tag step lines at their source (structured events).** Better long term, but step lines travel as
  strings through dispatch, pipeline, the operator bus and Telegram. Their prefixes are already a
  contract (`isToolStepLine`), so `feedLine` reads that contract in one place.

## Deliberate departures from GFM
- **No underscore emphasis.** `__init__`, `__tests__/` and snake_case stay as written; `*` and `**`
  still emphasise. Worker output is code-heavy, and losing underscores costs more than `_x_` adds.
- **No setext headings.** A line over `---` is a line and a rule: workers use it as a separator.
- **Step lines are matched by shape**, not only by prefix: one tool token, then a one-line target of
  at most 60 characters (or a shell command). Worker prose that starts with `🔧 Word: …` on one short
  line can still read as a tool line. That residual risk ends when step lines carry their kind as
  structured data (the option above).

## Consequences
- Two new pinned dependencies: `marked`, `highlight.js` (core plus registered languages only).
- Telegram output is produced by the same token walk; its tests pin the old shape.
- Restart-gated, like every console change.
- Follow-up (todo #70): long blocks fold in the browser (display only; no server-side truncation
  beyond the existing 600-char result preview), and output languages are read from shape (diff, JSON),
  never by highlight.js auto-detection. Rejected: a native `<details>` element, because it hides
  the whole block, and the first lines are what the operator scans for.

## Load the syntax module on demand · 21 December 2026

The browser can show, fold and copy the server's escaped text without
downloading highlight.js. Keep those controls in the initial script.
Request the syntax grammars only when a block near the viewport has
a supported language and fits the existing size bound. The module URL
comes from the local build and its content version. Block text and
language labels cannot choose a URL. Serve it behind the same login and
private cache policy as the [main script](0023-the-console-loads-its-bundle-by-content-version.md).

If loading or highlighting fails, leave the original text visible. Apply
colours through the existing fragment sanitizer only when the code is
still connected and the language and text have not changed. The browser
tests cover a delayed module, a failed download and an edited block.
