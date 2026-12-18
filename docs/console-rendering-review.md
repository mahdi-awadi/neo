# Console rendering review · 2026-12-18

## Scope and evidence

The review covers the operator console in `src/frontends/web/app.ts`. On revision
`41003d8`, 83 lines used `innerHTML` or `insertAdjacentHTML`. After this change,
46 lines use those APIs. The 37 removed calls include clearing containers and
rendering static labels. These counts measure source locations. Scanner findings
are counted separately because rules overlap and baseline fingerprints move.

Reproduce the inventory with `rg -n 'innerHTML|insertAdjacentHTML' src/frontends/web/app.ts`.
Run `bun --no-env-file test --timeout 120000 ./tests/console-hardening.e2e.test.ts`
with local Chromium installed. Both new browser cases failed against the earlier
renderer and passed with the updated renderer. They inject simulated responses
into a disposable console. They do not establish that the real server emitted
those malformed responses.

## Changed boundaries

- **Downloads.** The server creates a UUID per file. The browser accepts the exact
  root-relative download route with one UUID token and displays other values as
  plain filenames. The authenticated server still decides whether the token
  exists. File names and timestamps use native text and attribute setters.
- **Thread search.** The server's `snippetHtml` escapes three characters and marks
  matches. The browser creates only literal text and highlight nodes. It decodes
  the three entities once after identifying highlights. A thread action needs a
  positive safe integer. A stale failed request cannot clear a newer result.
- **Labels and controls.** Running tools, panel headers, project filters, thread
  navigation, loading and failure messages, and several decision labels now use
  DOM nodes. Panel counts and mixed-direction text retain their isolation.

## Remaining review surface

| Surface | Dependency and review requirement |
| --- | --- |
| Feed and thread rich messages | Assistant bodies rely on server formatting. Operator messages pass through escaped line formatting. Review new producers before allowing their HTML into the feed. |
| Escalations and plan documents | Escalation reasons use the server reason renderer. The plan preview depends on the checked Markdown view. Verify these renderers whenever accepted formats or links change. |
| Project, deployment, usage, queue, pins and decision templates | These mix escaped values, local templates and preformatted fragments. Review interpolations at the producer, including attributes, links and unescaped localization helpers. |
| Static markup | Three button assignments use the local kill icon. Keep it independent of incoming data. |

The remaining rich templates have no general browser-side HTML sanitizer. Keep
the security baseline unchanged. Review their server and client producers before
expanding the set of trusted content sources.
