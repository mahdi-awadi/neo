# ADR 0151 · Accept commands while the console downloads

Accepted locally on 2026-12-20.

Start the small entry build and compute the main bundle version at listener startup.
The first request shares any ongoing work. A build failure can retry on demand.

The authenticated console could still block a command on the whole application bundle
after ADR 0145. Include the small composer entry in the private, uncached page. Only the
locally built script can occupy that slot. Reject script terminators and leave session data in
escaped HTML attributes. The existing session, origin and CSRF checks still apply to every POST.

Keep the form, submit lock, keyboard handling, draft and attachment state on one instance.
The full app adopts that instance or mounts it if the entry was unavailable. The same localized
catalogues supply the initial labels. The feed receives accepted messages and the existing
bounded stream replay provides command replies. Early file selection or paste disables sending
until the upload controls are visible and the files are ready. Share and deep-link launches wait
for their routing code.

An accepted POST reserves a position in the existing event sequence before dispatch.
The response carries it in `X-Neo-Feed-Id`. Only the sending page draws that command.
The command consumes no replay storage. A receipt can precede replay or follow the
reply. Insert rows in event order before trimming the oldest ordinary row. Live events
in order still append after one tail check. Older servers without a receipt id keep
the previous arrival order. Reconnection still uses the last actual stream event.

The thread view reuses one form across projects. Keep drafts and pending requests
in memory by thread. A response can update only its own thread, and may clear
only the draft that was sent. Editing the same words again creates a new draft.
Changing threads drops staged files, except that a sent token stays reserved
until its POST finishes. A failed send releases any token already removed from
the form. No draft is written to browser storage.

The extra HTML on each navigation buys independence from bundle latency. Keep the main script
private, compressed and versioned. Benchmark shell-to-command time separately from the time
spent handling a command or waiting for the provider.
