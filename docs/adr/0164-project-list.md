# ADR-0164. Read the project list together

Accepted on 21 December 2026.

The Projects tab, Workspace and project commands share the same summary
builder. A 35-project list made 213 calls to list tasks. Each row also
looked up folders, open alerts and recent threads again. The list needs
to know whether a project has any threads. It can leave the thread titles
and message counts to the detail page.

Build an index for one request using task folder flags, running and queued
IDs in the usual queue order, project names with threads, historical
folders, live sessions and open attention items. The needs list sees all
the open items. Each project retains its own page limit before grouped
alerts are hidden. The list and the detail page use the same health logic.
Only one process observation supplies a session's state and text.

Keep the original folder resolution for ambiguous names. Session and
engine folder priority still apply. When reading the combined facts fails,
fall back to the existing isolated reads. No state outlives the request,
and no list item grants access to a folder.

Test individual rows against the list, including two same-named folders,
queued waits, historical work, waiting and retry states, alert counts over
the page limit and a queue change between polls. Count reads separately
to catch a return to per-project scans.
