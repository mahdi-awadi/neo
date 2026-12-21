# ADR-0165. Show current work first in Workspace

Accepted on 21 December 2026.

The old mobile landing page could select a project alphabetically and fill the
screen with missing test and catalogue data. It also inherited the Projects
tab's combined count of running and queued tasks. This hid direct sessions,
background work and the difference between executing and waiting.

## One authenticated read

The daemon opens one read-only SQLite connection on a dedicated local
thread for the enabled Workspace. The command handler collects the live
checkout bindings, state and typed activity of each session. The reader
combines these with a single ledger snapshot, the accepted project graph,
local repositories and service evidence. The thread has no SDK controls or
web session. Static settings exclude provider keys and the bot token.

One read runs at a time. Requests for the same environment can share the
next queued read. A started read cannot answer a newer refresh, for
example after a decision. Capture session facts when the read starts.
Recheck the web session and admin ownership after waiting. Refuse an
unavailable reader or the wrong environment with HTTP 503. Retrying the
work on the main thread would reintroduce the delay. The connection is
closed with the web service. Small in-memory fixtures and the separate
phone grant checks still use the same projection in process.

Keep the existing operator endpoint. Use the same session state as `/list` and
the project list in ADR-0164. Fold side and owned workspaces into their
canonical projects. An open session between turns counts as idle unless the
SDK still reports background work. An agent consultation can wait without
requiring an operator response. An approval, a decision or a session that
needs investigation belongs in **Needs you**. A project may appear in several
groups when separate lanes have different needs.

Select the worker, operation and activity times from a single session. Map
known live tools to translated categories. A durable running task can be
shown while worker details are unavailable. Keep its identity separate from
the worker so parallel tasks cannot inherit each other's command descriptions.
Use one SQLite query for outstanding task facts. Keep counts for the full
queue and at most five task previews per project, reserving room for the first
task of each pending status. Rank active projects before applying the page
limit and fetching detailed evidence.

Exclude customer work, transient checkout copies and ambiguous names from
activity. Never return worker or checkout identifiers, commands, task
instructions, outputs or arbitrary wait text. Keep the companion's existing
field allowlist. Having two checkouts with the same name must never allow
one to borrow a decision, verification or grant from the other.

## Navigation and refresh

Use the responsive React page, existing icon library and both locale
catalogues. Keep one selected project and allow overlap between project
counts. Provide a recent list when all work is idle. Leave empty check and
impact sections out. Preserve explicit warnings about invalid mappings and
actual evidence, including deployments and release reports.

When nothing is active, a single open decision or queued project can
otherwise occupy the whole list. Fill up to three places with the current
group and a separately labelled selection of recent projects. Exclude
duplicates and queued projects from these suggestions. Choosing a filter
limits the list to its members. Choosing it again restores automatic
selection.

Some decisions require Console's existing multi-question form. For a
visible operator decision on the same checkout, the only additional
field is the time of the earliest pending form. Omit hidden occurrences,
customer input and engine requests. Use the same scoped Console project
link with the `project-review` fragment. Focus the current **Needs you**
section after the fresh project read if the user has not moved on.
The link contains no decision reference and cannot submit an answer.

Show at most three recent outcomes drawn from the latest eight orders
per checkout. Use the existing folder and creation time index. Include
only recognized terminal states and safe work categories. Check an
associated task against its order, origin, folder and project before
showing its ID. Run history supplies no revision, verification or grant.

Refresh while visible at the Console's 15-second cadence and on return to
the tab. Avoid overlapping automatic reads, action requests, open dialogs
and visible pairing codes. Discard out-of-order results. A temporary read
failure leaves a labelled snapshot with mutation controls disabled.
Authorization failure and a mismatched environment clear the projection.
An explicit selection, keyboard focus or touch in the details pane keeps
the target stable when a different project becomes the most recently active.
Manual refresh and an environment switch lock actions until the read finishes.

The authenticated HTML includes translated loading text and a Console
link. Preload the same development snapshot that the application requests.
This lets the read overlap the script download. Keep the existing session
checks and no-store policy. The application still fetches normally on
browsers without preload support. No project data goes into the HTML.

**New task** opens the existing Console form. Offer it for an exact checkout
in the Console picker. The link carries only the project name in a fragment.
A fresh repository list must have exactly one match. Allow typing while
the list loads, disable the picker and submission until it resolves, and
leave the picker empty on failure. Preserve an existing draft and its
destination. Sending always requires the existing
operator action. No new dispatch endpoint, worker launch on page load,
database migration, third-party assets or polling service is needed.

**History** sets the Console's existing project filter and opens its
search form. The separate fragment keeps a project name out of the global
search field. Only a submitted search requests results. Telegram query
links continue to open a search directly.

## Verification

Run the Workspace tests and both browser languages. Cover a long list, a
busy project with parallel work, parked sessions, a dropped connection,
pairing, stale decisions, zero results and revision mismatches. Exercise the
phone and desktop layouts, keyboard selection, accessibility checks and the
empty draft handoff to Console. Check the reader against a direct view of
the same fixture, including a write between snapshots. Hold a pending read
while submitting a Console message and expiring the session.
