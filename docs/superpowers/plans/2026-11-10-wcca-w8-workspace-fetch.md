# W8 governed public research transport

Planner: `wcca_fetch_plan`, configured planner, 2026-11-10. Extends Task6/7 of the W8 plan and ADR-0109; no network activation or model probe is authorized by this document.

## Interface and authority

- [ ] Implement `createWorkspaceFetch(deps).fetch(binding,url,signal)` with an injected pinned-request seam. The existing façade forwards its cancellation signal and never holds the workspace mutex over approval/network waits.
- [ ] Bind source, current attempt, ordinary canonical WebFetch governor, administrator destination restrictions and central limits in engine dependencies. Check ownership after every asynchronous boundary. Disabled/restricted/customer sessions refuse before DNS or approval. Specific denied domains must survive a general public-network classification.
- [ ] Permit HTTP(S) GET only; reject userinfo, ambiguous URLs, secret-bearing URLs, local/admin destinations and unapproved ports. Every redirect gets fresh policy/approval/DNS validation; no downgrade, redirect loop, cookies, authorization or referer propagation.
- [ ] Resolve all addresses through the OS resolver. Refuse malformed, oversized or mixed public/private answers. Classify using Node `isIP`/`BlockList` and documented special-use ranges, including mapped/transition IPv6. Pin the selected numeric address; never resolve the approved hostname again in the transport.

## Concrete transport

- [ ] Reuse `runCommand` with a trusted absolute curl executable and supported-version/features preflight. Curl is an explicit runtime dependency; do not install packages or infer vendor-private executable layouts.
- [ ] Use argv-only `-q` first, `--connect-to` preserving original Host/SNI/certificate identity, `--proxytunnel`, restricted protocols, manual redirects, no retries, positive streaming body limit and identity encoding. Do not load curl configuration/netrc/cookies. Parse bounded JSON write-out metadata and bounded text body; malformed/truncated output is unavailable.
- [ ] Use exact minimal transport environment. Preserve configured proxy/NO_PROXY routing and CA trust, including supported treatment of `NODE_EXTRA_CA_CERTS`; no model credentials, binding environment, client keys or insecure flags. Proxy rejection never falls back to a direct connection. Unrepresentable routing/trust configuration refuses.
- [ ] Bound bytes, metadata, addresses, redirects, output and cumulative timeout in pure config readers. Zero timeout creates no timer. Cancellation stops transport and prevents late DNS/approval completion from starting it. Return redacted text as untrusted data, never execute/render it.

## Verification

- [ ] Failing-first URL/IP/DNS/rebinding/approval/redirect/cancellation tests; exact argv/env/CA/proxy contract; body/metadata/MIME/redaction/timeout-zero tests; façade cancellation-and-drain regression.
- [ ] Focused suites and typecheck, configured planner final review, local commit.
- [ ] Supported-executor real HTTP/HTTPS/IPv6/proxy/CA/SNI/cancellation acceptance. Injected transport tests do not prove real connectivity; keep this operational gate open when the executor blocks local fixtures.

## Decision evidence

Pinned Bun1.3.11 custom Node Agent cannot be assumed to provide a socket seam: `src/js/node/_http_agent.ts` has no-op `addRequest`; requests use internal fetch. Its explicit proxy evaluates NO_PROXY against a numeric URL, unlike the required original-host policy. Curl8.12.1 supports numeric connect targets with original authority and proxy routing. Rejected: unpinned fetch, assumed custom Agent, hostname-resolving proxy, handwritten HTTP/IP parser, another SDK client or broker.

Primary references: [Bun pinned agent](https://raw.githubusercontent.com/oven-sh/bun/bun-v1.3.11/src/js/node/_http_agent.ts), [Bun pinned proxy selection](https://raw.githubusercontent.com/oven-sh/bun/bun-v1.3.11/src/bun.js/webcore/fetch/FetchTasklet.zig), [curl CONNECT_TO](https://curl.se/libcurl/c/CURLOPT_CONNECT_TO.html), [curl pinned proxy](https://raw.githubusercontent.com/curl/curl/curl-8_12_1/lib/http_proxy.c), [curl pinned routing](https://raw.githubusercontent.com/curl/curl/curl-8_12_1/lib/url.c), [Node BlockList](https://nodejs.org/api/net.html#class-netblocklist), [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/), [IANA IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/).
