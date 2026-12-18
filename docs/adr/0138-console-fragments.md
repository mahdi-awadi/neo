# ADR 0138 · Keep message formatting separate from console controls

Accepted locally on 2026-12-18.

## Context

The operator console combines local controls with HTML from the server. Message bodies, approval reasons and plan previews need Markdown formatting, code fences and links. Delegated click handlers use attributes and classes on the surrounding console. A formatted message should never define an action for those handlers.

## Decision

Use two isolated [DOMPurify](https://github.com/cure53/DOMPurify) instances in the browser. Pin the runtime dependency in Bun. Keep the existing server escaping and link checks.

- Pass incoming rich text through `formattedMessage` before embedding it. Keep only the formatting tags and classes produced by the server, language labels, disabled task checkboxes and web or email links. Exclude local fragments, IDs, styles and action attributes.
- Pass each completed HTML template through `consoleFragment`. Insert the resulting nodes with DOM methods. The template policy also supports local forms, icon paths, download and history links, accessibility labels and a limited set of layout styles. An empty sanitizer result yields an empty fragment.
- Continue using text nodes for plain text and native controls for inbox edits. Never treat server content as a local template. Every new rich producer needs review at the point where its content enters a template.

## Consequences

Mixed templates parse twice for the rich portion. This allows the final parse to check the composed markup, including locally generated controls. New presentation features may need an explicit policy change. Check those changes with the [console regressions](../console-rendering-review.md). The browser policy does not replace authorization or version checks on the server.
