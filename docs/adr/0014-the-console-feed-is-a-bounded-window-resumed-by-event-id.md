# The console feed is a bounded window, resumed by event id

**Status:** accepted (2026-10-06)

The web console froze. The web channel kept every feed event since the daemon started, in memory,
and replayed all of them to each new SSE connection. After 32 h of uptime that was 9,729 events
(3.6 MB) per page load. The page then appended each one with a full scan of every feed node and a
forced layout (`scrollTop = scrollHeight`), so the work grew with the square of the history. A fresh
browser profile showed a 50 s long task, 14.8 s of layout, and a page that did not answer for
minutes. An EventSource reconnect replayed the full history again, so the feed also doubled.

## Decision

1. **The engine keeps only a replay window** of the newest feed events (`webFeedWindow`, default
   500). Older events drop out. Pending escalations are always replayed, even when they are older
   than the window, and an answered escalation is never replayed as answerable.
2. **Every feed event has an increasing id**, sent as the SSE `id:`. A reconnect sends
   `Last-Event-ID` (the browser does this itself) and gets only the later events in the window.
3. **The page keeps the same window** of feed rows and does O(1) work per event: it styles only the
   new row and scrolls at most once per animation frame.

## First connection on a busy console · 21 December 2026

The page asks for the latest 12 events on first connection. If older text is
available, the server sends the recent rows and all remaining controls, files
and state changes together in one `recent` event. Its SSE id is the last event
in the snapshot. There is no await between reading the window and subscribing.
Older clients and reconnects with a cursor keep the original stream protocol.

The authenticated page reads earlier text, echoes and notices separately
from `/api/feed?before=<id>`. The response is a finite event stream marked
`no-store`. It reads only entries still in the same window. Under heavy traffic
an old row may have left that window by the time the request arrives. The
ledger remains the record. An interruption displays a localized notice and
leaves the live connection alone. This request never contains action buttons.

Insert delayed rows in event order, preserve the scroll position and yield
between frames. A receipt also reserves its place before the reply
([ADR 0151](0151-early-console-input.md)). The usual live append checks the
tail. Inserting a late row can shift later entries within the bounded window.
Both paths trim the oldest ordinary row and keep pending approvals.

## Reading above the bottom · 1 January 2027

Removing the oldest row moves the text under a reader unless the browser anchors
the view. A hidden tab has no anchoring, and not all browsers have it. So the page
trims in the animation frame that follows the bottom, not on each event. While the
reader is above the bottom it trims nothing. A hard limit of twice the window
still applies on each event. It also covers a background browser tab, where
animation frames stop. Past that limit the reading position can move.

## Considered options

- **Persist the feed and page through it.** Rejected: the feed is a live view. The ledger and
  Telegram already keep the record; a second store would duplicate it.
- **Fix only the page (virtualize the list).** Rejected: the server would still send 3.6 MB per
  connect and keep an array that grows for the life of the daemon.
- **A time-based window (e.g. last 6 h).** Rejected: a busy hour can still be thousands of events;
  a count bounds the cost directly.
