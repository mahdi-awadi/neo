# Console rendering review · 2026-12-18

## Current rendering path

[ADR 0138](adr/0138-console-fragments.md) covers the 44 remaining app insertions, the compatibility matrix replacement and five insertions in history, Markdown links and syntax highlighting. The TypeScript console modules now use DOM methods for insertion. Server HTML has a narrower policy than the console's local controls.

The new Chromium test first reproduced a button and an action-bearing span inside a simulated message. It checks that formatting, code language, disabled task state and safe external links survive while console actions and local navigation are removed. A second check scans console TypeScript modules for direct HTML insertion. Run both with

```sh
bun --no-env-file test --timeout 120000 ./tests/console-rich-feed.test.ts ./tests/console-hardening.e2e.test.ts
```

The following entries describe earlier revisions, in order.

## Initial review and evidence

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

## Review surface before ADR 0138

| Surface | Dependency and review requirement |
| --- | --- |
| Feed and thread rich messages | Assistant bodies rely on server formatting. Operator messages pass through escaped line formatting. Review new producers before allowing their HTML into the feed. |
| Escalations and plan documents | Escalation reasons use the server reason renderer. The plan preview depends on the checked Markdown view. Verify these renderers whenever accepted formats or links change. |
| Project, deployment, usage, queue, pins and decision templates | These mix escaped values, local templates and preformatted fragments. Review interpolations at the producer, including attributes, links and unescaped localization helpers. |
| Static markup | Three button assignments use the local kill icon. Keep it independent of incoming data. |

At this stage the remaining rich templates had no general browser-side HTML sanitizer. Keep
the security baseline unchanged. Review their server and client producers before
expanding the set of trusted content sources.

## Roadmap review on 2026-12-18

The email notice at `fbe87b3b` adds a fixed translation to the inbox. The operator's draft still goes through `esc` before insertion into the textarea. The planner uses React text nodes and does not receive email content. The commit scan reported 34 medium findings in the existing web renderer and one in the Telegram code-point cut. Each reported source line was also present at `b622f5e4`. No baseline was changed.

| Input | Rendering path checked | Regression coverage |
| --- | --- | --- |
| Operator and assistant messages | `web-channel.ts` adds rendered HTML only to assistant history rows. `feed-line.ts` formats model prose using `format.ts`. Plain text and code are escaped. The web link renderer checks the destination and escapes the attribute. | Console rich feed, threads, history and Markdown link tests |
| Approval reasons and plan previews | `reasonHtml` escapes ordinary reasons and formats shell or publication commands as code. Both the live channel and decision detail use the same helper. The plan preview route renders the checked file with `mdToHtml` for the web. | Card UI, needs-you and console hardening tests |
| Project, usage and queue values | The app's `ltr` and `iso` helpers escape the wrapped text. Usage, deployment and project templates take the formatting helpers. Queue buttons escape their IDs and titles. Fixed kill icons carry no incoming values. | Project, deployment, change-set and usage tests |

The focused console run passed 133 checks in 12 files. These checks cover known producers and scenarios. They do not prove every rich fragment safe. Continue to review any new HTML producer and keep untrusted content in text nodes.

## Inbox follow-up · 2026-12-18

The inbox uses native DOM nodes for sender details, subject, body, the Gemini notice, editable replies, revision notes and recovery copies. No email or draft field is interpreted as markup. This removes two more HTML assignments, leaving 44 locations in `src/frontends/web/app.ts`. This count is independent of scanner findings.

A periodic refresh previously rebuilt every row and discarded edits. Rows now retain their controls for the same ID, draft version, status and Gemini setting. Only the latest successful read can install a draft and its version together. An event or action response cannot relabel an older edit with a newer version. A replaced row can display its previous local edits as read-only text. Deleting the message, losing authorization or reloading the document clears those local copies.

The Chromium regression in `tests/console-hardening.e2e.test.ts` exercises the compose fields, literal markup, refresh, draft replacement and the version posted with a revision request. The card tests also cover an approval arriving while a replacement is being drafted.

## History and Arabic formatting follow-up

The history tab and thread search now share a parser for highlighted snippets. It recognizes only exact opening and closing mark tags, then decodes the three escaped characters once. History escapes every text run again before adding its own balanced highlights and bidirectional number isolates. The message renderer also preserves the server's number class on Arabic text.

The scan of `b68c9f35` reported a medium regex warning at the history call to `RTL_SCRIPT.test`. The expression in `src/engine/bidi.ts` checks a single character class with no repetition or alternation. It makes a linear search for an Arabic or Hebrew character. Keep the shared check and the scanner rules unchanged.

Run the additional regression with `bun --no-env-file test ./tests/console-history.test.ts`.
