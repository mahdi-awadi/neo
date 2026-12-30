# The console loads its bundle by content version

**Status:** accepted (2026-10-06) · extends ADR-0017 (the bundled console) and ADR-0022 (the PWA)

The console page is `no-store`, but its bundle `/app.js` was served with plain `no-cache`. Cloudflare,
in front of the console, rewrites `no-cache` to `max-age=14400` (the zone's Browser Cache TTL). After a
daemon restart, a phone got the new page shell and kept the four-hour-old bundle: the old catalogue
had no `pwa.*` keys (the install chip showed the raw key `pwa.install`) and the old code never wired
the new menu button (the drawer did not open).

The page now asks for **`/app.js?v=<bundle version>`**: the first 16 hex characters of the SHA-256 of
the built bundle. A changed bundle is a new URL, so no browser or CDN copy of the old bundle can answer
it. That URL is served `private, max-age=31536000, immutable`; any other `/app.js` URL (no version, an
old version) gets the current bundle with `private, no-cache`. `private` keeps a shared cache from
storing a bundle that sits behind the session.

## Considered options

- **Stronger `no-store` headers on `/app.js`.** Rejected: it fights the CDN instead of removing the
  failure mode, and a zone setting can still override it. A versioned URL is correct under any cache.
- **A Cloudflare rule or "respect existing headers" only.** Not enough alone: it is an external
  setting outside the repo that can drift. It is still worth setting (operator's call).
- **A version from the git commit or the daemon start time.** Rejected: it changes when the bundle
  does not (needless reloads) and needs git at runtime. The content hash changes exactly when the
  bundle does.
- **A hashed file name (`/app.<hash>.js`).** Equivalent; the query string keeps the one `/app.js`
  route and the service worker's `/app.js` exclusion unchanged.

## Version the console stylesheet too (2026-12-20)

The stylesheet accounted for about 51 KB of a 69 KB signed-in document on every
navigation. Extract its static block once from the source template before filling
any slots. The link precedes the script preload so the browser can prioritize
layout. A missing block or one containing dynamic slots stays in the document.

Serve `/console.css` through the same authenticated, content-versioned private
cache policy as the app bundle. A browser that accepts gzip can fetch the static
stylesheet compressed. Keep personalized HTML and JSON outside the compression
cache, and leave the public service-worker shell unchanged.

A blocking stylesheet delayed the early composer on cold connections. Keep
the marked input, frame and responsive rules inline, preload the full sheet and
apply it when ready. Both sets come from the same template. The rest of the
page can take longer to load without delaying a command or replacing its draft.

## Workspace static assets (2026-12-21)

The optional Workspace stylesheet follows the same gzip negotiation as the
script. Both retain the admin check and private no-store policy. Load static
source files and translated link labels once on first use. Fill the page
language, direction and CSRF token separately for every request. An
English and Arabic session test checks that these values stay separate.

## Script transfer on slow connections (2026-12-21)

For static JavaScript, prepare Brotli on the first request that accepts
it at least as readily as gzip. During preparation, send gzip if the
browser also accepts it. A browser that requests only Brotli can await
the shared result. Use asynchronous compression for both encodings and
keep one copy of each result per static source. The quality setting of
10 trades a one-time background cost for smaller downloads. CSS keeps
gzip because its additional savings were small.

The route still authenticates the request before serving the bytes.
`Vary: Accept-Encoding` separates variants. A version always identifies the
original source. Keep per-session HTML and all API responses outside this
cache. A compression failure still leaves the original script available.

## Send one language per visit (2026-12-21)

The English and Arabic catalogues have the same keys. Each signed-in page
selects the script containing its own catalogue, packaged with the common
browser code. The server and browser initialize i18next with the same
settings. The browser has its strings synchronously with no extra request.

The hash covers both the selected catalogue and the application code.
Look up a version by its hash alone, even if a different tab changed the
language cookie after the page loaded. Keep a bilingual script for bare
and outdated URLs, served with private revalidation. A language switch
can now require a second transfer. The browser may privately cache each
current version. No script contains session data.

## Consequences

- An open tab keeps its bundle until it reloads the page; the next page load always gets the new one.
- The service worker still never touches `/app.js` (its rule matches the path, not the query).
