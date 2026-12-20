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

The extra HTML on each navigation buys independence from bundle latency. Keep the main script
private, compressed and versioned. Benchmark shell-to-command time separately from the time
spent handling a command or waiting for the provider.
