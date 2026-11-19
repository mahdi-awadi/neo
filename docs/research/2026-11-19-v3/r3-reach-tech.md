# R3: Technology to reach and use Neo (checked 19 Nov 2026)

Labels: **V** = verified today (source given), **VC** = vendor claim (read today, from the vendor), **NV** = not verified.
Host facts (V, read-only shell): 8 vCPU, 31 GB RAM, **no `/dev/kvm`, no vmx/svm CPU flags**, `bwrap` 0.10.0, Docker,
**no `ffmpeg` or `opusenc`**. Neo pins `@modelcontextprotocol/sdk` 1.32.1 and grammY 1.44.0 (`package.json`, `node_modules`).

## 1. Speech to text (Telegram voice = OGG/Opus)

Key fact: **Whisper has no Kurdish.** Its language table has `ar` and `fa` but no `ku`/`ckb`
(V, github.com/openai/whisper `whisper/tokenizer.py`). So every Whisper build (faster-whisper, whisper.cpp,
large-v3, turbo, OpenAI `whisper-1`) cannot be told to transcribe Sorani.

| Option | Version / licence | Arabic | Sorani (ckb) | English | CPU / price | Data leaves host |
|---|---|---|---|---|---|---|
| faster-whisper + large-v3 / turbo | 1.2.1, MIT (V, PyPI/GitHub) | yes (`ar`) | **no** | yes | CPU int8 supported. Only CPU benchmark is the *small* model: 13 min audio in 1m42s, int8, 8 threads, i7-12700K (V, README). large-v3 CPU speed NV | no |
| whisper.cpp | v1.9.5 (6 Oct 2026), MIT (V, GitHub) | yes | **no** | yes | CPU speed NV | no |
| Meta Omnilingual ASR | 0.2.0 (22 Dec 2025), Apache-2.0 code+models (V, repo LICENSE) | `arb` CER 2.4; **`acm` (Iraqi/Mesopotamian) CER 14.7, only 2.0 h training**; `apc` 11.5; `afb` 41.8 | **`ckb_Arab` CER 6.0** (59.6 h) | `eng` CER 3.0 | Figures are **CER, not WER**, 7B LLM-ASR (V, `per_language_results_table_7B_llm_asr.csv`). Sizes 300M–7B; 300M "unlimited" ~5 GiB VRAM; GPU-only benchmarks; CPU speed NV. Non-"Unlimited" models accept only audio < 40 s (V, README) | no |
| NVIDIA Canary-1b-v2 / Parakeet-tdt-0.6b-v3 | Canary CC-BY-4.0 (Parakeet licence NV) | **no** (25 European langs) | no | yes | — (V, HF card) | no |
| NVIDIA Nemotron 3.5 ASR streaming 0.6B | OpenMDW-1.1 | `ar-AR`, FLEURS WER 12.0–13.5 (VC, HF card) | no | yes | Card lists NVIDIA GPUs only; CPU NV | no |
| Gemini audio input | e.g. `gemini-3.5-flash-lite` audio $0.30/1M tok; `gemini-3.1-flash-lite` $0.50/1M (V, aistudio pricing) | NV | NV | yes | 32 tok/s audio = 1,920 tok/min → ~$0.0006–0.001/min; OGG and Opus accepted; 20 MB inline; 9.5 h max (V, aistudio audio doc) | yes; **free tier: used to improve products; paid: not** (V) |
| OpenAI `gpt-transcribe` | $0.0045/min (V, pricing). `whisper-1`, `gpt-4o(-mini)-transcribe` deprecated, shutdown 26 Feb 2027 (V) | NV (codes ISO 639-1/3) | NV | yes | ogg accepted, 25 MB/file (V) | yes; retention NV |
| ElevenLabs Scribe v3 / v2 | $0.20/h batch, $0.22/h live (V, pricing/api) | v2 "Good" tier 10–20 % WER (VC) | only "Kurdish (kur)", "Moderate" 25–50 % WER (VC); Sorani not named | yes | OGG/OPUS accepted (V) | yes; zero-retention NV |
| Deepgram Nova-3 | $0.0043/min mono, $0.0052/min multi; $200 free credit (V) | `ar-IQ` Iraqi code on the page (V, curl+grep) ; WER NV | **`ckb`** (and `kmr`) monolingual (V, curl+grep models-languages-overview) | yes | — | yes; retention NV |

No source gave a published **WER** for Iraqi Arabic or Sorani for any of these (NV). Whisper Arabic WER NV (paper not read).
Telegram downloads via `getFile` up to 20 MB (V, bots FAQ) — enough for voice notes.

**Recommendation.** Two-step design, behind one `transcribe(lang?)` engine port:
- Default path: **Deepgram Nova-3** for `ckb` and `ar-IQ` (the only API verified today with codes for both), or Gemini paid tier
  (cheapest; Kurdish/Iraqi quality unverified) — pick by a 20-clip golden test of the operator's own voice notes.
- Private/offline path: **Omnilingual ASR 300M–1B "Unlimited" on CPU** (Apache-2.0; the only open model with Sorani and
  Iraqi data). The CER table is for the **7B** model (30 GiB FP32 — does not fit ~15 GB free RAM); no per-language CER
  was read for 300M/1B, and CPU latency is unknown — measure both before relying on it. faster-whisper turbo is a
  candidate English fallback (its Arabic WER not read).
- Risk: own work on the operator's voice is fine for any vendor; customer voice must stay off Claude (already a rule).
  Effort: S for an API path, M for self-hosted (Python sidecar in Docker, ~5–10 GB RAM, NV).

## 2. Text to speech (short AR/EN spoken summaries)

`sendVoice`: "audio must be in an .OGG file encoded with OPUS, or in .MP3 format, or in .M4A format", up to 50 MB
(V, core.telegram.org/bots/api). Gemini TTS returns WAV/raw PCM 24 kHz (V) and Piper writes WAV, so Neo needs an
encoder (Piper output format NV): **ffmpeg/libopus is not on the host** (V) — ship it in the TTS container.

| Option | Licence / price | Arabic | Evidence |
|---|---|---|---|
| Gemini `gemini-3.8-flash-tts` / `-lite-tts` | $0.50/1M text in; $9 / $6 per 1M audio out to 31 Dec 2026, doubles 1 Jan 2027 (V) | "Standard Arabic", "Egyptian Arabic" listed (V) | 30 voices + library; GA status of 3.8 not stated (V) |
| OpenAI `gpt-4o-mini-tts` / `tts-1` | $0.60/1M text + $12/1M audio; tts-1 $15/1M chars (V) | NV | — |
| ElevenLabs Flash/Turbo; Multilingual v2/v3 | $0.04 / $0.08 per 1K chars (V) | NV | — |
| Deepgram Aura-2 | $0.030 per 1K chars (V) | NV | — |
| Piper (OHF-Voice/piper1-gpl) | engine v1.8.0, **GPL-3.0**; old rhasspy/piper archived (V) | voice `ar_JO-kareem` low/medium, 22.05 kHz, 1 speaker (V, piper-voices) | Arabic dataset licence "see URL" (V). WAV output and CPU speed NV (not read today). Quality NV |
| Chatterbox Multilingual V3 (Resemble AI) | MIT, 0.5B (V, HF) | HF tag `ar` only (V); real quality NV | CPU speed NV |
| Kokoro-82M | Apache-2.0 | **no Arabic** (V, VOICES.md) | — |
| MMS-TTS `ara` (Meta) | **CC-BY-NC-4.0** (V) — not for commercial use | yes | — |
| XTTS-v2 (Coqui) | licence "other" on HF (V); exact terms NV | NV | — |

No primary quality score (MOS) for Arabic was found for any engine (NV).
**Recommendation:** Gemini 3.8 Flash-Lite TTS (paid tier) → ffmpeg `libopus` → `sendVoice`. Offline fallback Piper
`ar_JO` + `en_US` (GPL engine run as a separate process/container keeps Neo's code clean). Effort S–M.

## 3. Telegram Bot API (latest **10.4, 9 Nov 2026**, V core.telegram.org/bots/api-changelog)

| Feature | Facts (V unless marked) |
|---|---|
| Streaming | `sendMessageDraft` (9.3, 31 Dec 2025; all bots 9.5, 1 Mar 2026). **Private chats only**, a "temporary 30-second preview"; the bot must then `sendMessage` the final text. Empty text = "Thinking…" placeholder (10.0). `can_stop` / `keep_on_stop` (10.3) → update `stopped_message_generation` (`MessageGenerationStopped`: chat, thread, draft_id). `sendRichMessageDraft` (10.1) streams rich messages. |
| Topics in private chats | `sendVoice` text: private chats need the bot's "forum topic mode enabled". 9.3: `has_topics_enabled` on User, `message_thread_id` in private chats; 9.4: bots can `createForumTopic` in private chats; 10.4: topic links. → one topic per project/order in the operator's DM. |
| Checklists | `sendChecklist` (9.1) **requires `business_connection_id`** (V) — not usable in a plain bot DM; `editMessageChecklist` NV. |
| Ephemeral messages | 10.2–10.4: edit/delete methods (V); "visible to one user" semantics NV; 10.4 lets a bot reply ephemerally to a callback query. |
| Widgets | 10.4 HTML widgets (`sendWidget`…), production: private chats only, protected content. |
| Guest mode | 10.0: bot answers in chats it is not a member of (`answerGuestQuery`). |
| Mini Apps | Full-screen since 8.0 (Nov 2024): `requestFullscreen()`, `isFullscreen`, safe-area insets. `initData` check: secret = HMAC-SHA256(bot token, key "WebAppData"); sorted `key=value` lines; compare `hash`; check `auth_date`. Third-party check: Ed25519 `signature` (base64url) over `bot_id:WebAppData` + fields; prod public key `e7bf03a2…ed242d`. 10.2: Mini App methods blocked from foreign origins (on from 20 Jul 2026). |
| Voice / video note | `Voice`: file_id, file_unique_id, duration, mime_type?, file_size?. `VideoNote`: + length (diameter), thumbnail?. 10.2 adds `InputMediaVoiceNote` in rich messages. |
| Limits | ~1 msg/s per chat; 20 msg/min per group; ~30 msg/s broadcast (paid up to 1000/s) (bots FAQ). Upload 50 MB, download 20 MB; local Bot API server: 2000 MB up, no download limit. Draft-call rate limit NV. |

Neo today: `src/engine/telegram-auth.ts:5` validates the **Login Widget**, not Mini App `initData` (different key
derivation). grammY 1.46.0 (26 Aug 2026) is latest; installed `@grammyjs/types` already has `sendMessageDraft` and
`sendRichMessageDraft` (V, node_modules). 10.4 widget support in grammY NV.
**New in 2026 that a console can use:** draft streaming with Stop button, private-chat topics per order, ephemeral
callback replies (approval cards that do not clutter history), rich messages (tables, buttons, expandable quotes),
guest mode, widgets. Effort S each.

## 4. Model Context Protocol (current revision **2026-07-28**, V modelcontextprotocol.io/specification/versioning)

- **Breaking:** stateless — no `initialize`, no `Mcp-Session-Id`, no GET stream, no SSE resumability; each request
  carries version and capabilities in `_meta`; mandatory `server/discover`; `subscriptions/listen` for change
  notifications; Multi Round-Trip Requests (`InputRequiredResult`) replace server→client requests (V, changelog).
- **Streamable HTTP:** one POST endpoint; JSON or per-request SSE; headers `MCP-Protocol-Version`, `Mcp-Method`,
  `Mcp-Name` required and must match the body; servers **MUST validate `Origin`** (403 if invalid), SHOULD bind
  127.0.0.1 locally, SHOULD authenticate all connections (V).
- **Authorization (optional, HTTP):** server = OAuth 2.1 resource server; MUST serve RFC 9728 Protected Resource
  Metadata; MUST validate token audience (RFC 8707); MUST NOT accept or pass through other tokens; clients send
  `resource`, PKCE S256, validate `iss` (RFC 9207). **Client ID Metadata Documents** SHOULD be supported; **DCR is
  deprecated** (V, authorization page + changelog).
- **Long-running work:** Tasks moved to extension `io.modelcontextprotocol/tasks` (Beta, "to Core"):
  `CreateTaskResult` → `tasks/get` polling, `tasks/update` for mid-flight input, `tasks/cancel`; statuses working /
  input_required / completed / failed / cancelled (V).
- **Elicitation:** now delivered through MRTR inside results; URL-mode `elicitationId` and completion notice removed (V).
- **MCP Apps** `io.modelcontextprotocol/ui`, **Stable**; `ui://` HTML resources (`text/html;profile=mcp-app`) in a
  sandboxed iframe, postMessage JSON-RPC; package `@modelcontextprotocol/ext-apps` 2.0.4, MIT (V).
- Client matrix (community-maintained, V raw mdx): Claude web = Apps + Tasks; Claude Desktop = Apps; Claude Code = Tasks.
- **TS SDK:** `@modelcontextprotocol/sdk` 1.32.2 still has `LATEST_PROTOCOL_VERSION = '2025-11-25'`; the split
  `@modelcontextprotocol/server` / `client` **2.4.0** (23 Oct 2026, MIT) contain 2026-07-28 (V, npm tarballs).
- **Claude apps (web/Desktop/mobile/Cowork):** connect from Anthropic's cloud, egress `160.79.104.0/21`; auth =
  OAuth (DCR or CIMD; CIMD only if AS metadata has `client_id_metadata_document_supported: true` and `none` in
  `token_endpoint_auth_methods_supported`), authless, or static header (**beta, limited orgs**). Callback
  `https://claude.ai/api/mcp/auth_callback`; 401 + `resource_metadata` required; 10 s endpoint timeout (V,
  claude.com/docs/connectors/building/authentication). Private servers need "MCP tunnels" — research preview,
  **Claude Enterprise only, by request** (V, claude.com/docs/connectors/mcp-tunnels/oauth). So for Neo the server
  must be **public HTTPS**, and OAuth means Neo must run or delegate an authorization server (out of spec scope).
- **Claude Code:** `claude mcp add --transport http <name> <url> [--header "Authorization: Bearer …"]`,
  `headersHelper`, OAuth via `/mcp` with its own CIMD and loopback redirect on any port (V, code.claude.com/docs/en/mcp).
- **Security guidance** (V, security_best_practices): confused deputy (per-client consent), token passthrough ban,
  SSRF (block private ranges, egress proxy), state-handle hijacking (bind handles to user), local server compromise,
  scope minimisation.
**Recommendation:** expose Neo as a remote MCP server on SDK 2.x: tools `order_create`, `order_status`, `approve`
returning Tasks handles (fallback to plain start/poll tools; Tasks support in SDK 2.x NV). Step 1 (cheap): Claude
Code with `--header "Authorization: Bearer …"` — no authorization server needed. Step 2: claude.ai/mobile via OAuth
+ CIMD, one user, narrow scopes, behind the Cloudflare proxy (proxy from a memory note, unchecked). Effort M for
step 1, M–L for step 2 (auth server). Risk: public auth surface on a public dev host; run `/security-scan`.

## 5. A2A and ACP

| | A2A | ACP (Agent Client Protocol) |
|---|---|---|
| Version | spec v1.0.1 (28 May 2026; v1.0.0 12 Mar 2026) (V, GitHub) | protocol version 1; schema-v1.33.0 (18 Nov 2026) (V) |
| Governance | Linux Foundation; site banner: joined Agentic AI Foundation (V, a2a-protocol.org) | Interim: jointly Zed + JetBrains, moving toward a foundation (V, governance page) |
| TS SDK | `@a2a-js/sdk` 1.3.0, Apache-2.0 (V, npm) | `@agentclientprotocol/sdk` 2.8.0 (18 Nov 2026), Apache-2.0 (V) |
| Purpose | agent ↔ agent across vendors | editor ↔ coding agent, JSON-RPC over stdio; remote "work in progress" (V) |
**Plain answer:** A2A — **no real use** for a one-operator engine today (no foreign agents to talk to). ACP —
**small, optional use**: it would let the operator drive Neo from Zed/JetBrains, and "Claude Agent" is listed via an
SDK adapter (V, agents page; Zed/JetBrains as ACP clients NV). Not a priority; MCP + Telegram cover the need.

## 6. Computer and browser use

- **API tool:** `computer_toolset_20260801` (no beta header) for Fable 5.2, Mythos 5.2, Opus 5.5, Sonnet 5.5,
  Haiku 5.5; 17 members incl. `zoom`; older `computer_20251124` for Opus 4.5–4.7. Reference sandbox:
  `anthropics/claude-quickstarts/computer-use-demo` Docker (Xvfb, Mutter, Firefox) (V, platform docs).
  Screenshot ≈ 1,000–1,800 input tokens (V).
- **Claude Code:** computer use is a built-in MCP server, **macOS only in the CLI, interactive only (not `-p`)**, Pro/
  Max/Ultra (V, code.claude.com/docs/en/computer-use). Claude in Chrome (`--chrome`) needs a visible Chrome with the
  extension and `/login` (not API key / setup-token) (V) → **neither fits a headless Linux engine.**
- **Alternatives:** Playwright MCP v0.0.86, Apache-2.0 (`--isolated`, `--headless`; `--allowed-origins` "does not
  serve as a security boundary") (V, README); Chrome DevTools MCP 1.13.0, Apache-2.0 (exposes all browser content to
  the client) (V); Stagehand MIT (npm latest 4.4.0, GitHub release tag 3.7.4 — both seen) (V); browser-use 1.0.6, MIT (V).
- Agent SDK: no page read today on how the SDK exposes computer or browser control (NV); MCP servers are the path.
- Neo today: shared Chromium on 127.0.0.1:9222, workers attach `@playwright/mcp --cdp-endpoint … --isolated`
  (V, `docs/browser.md:3,33`). Keep it.
- **Injection risk (VC, anthropic.com/research/prompt-injection-defenses, 24 Nov 2025):** best-of-N attack success,
  model only 8.0 % (Opus 4.5) to 13.8 % (Sonnet 4/4.5); with Claude in Chrome's improved safeguards 1.4–2.4 %. Those
  classifiers are a Chrome-extension/API feature; Neo's Playwright path was not shown to have them. "No browser agent
  is immune". Anthropic advice:
  dedicated VM/container, no logins or secrets in reach, domain allowlist, human confirm for payments/terms (V,
  computer-use doc). Anthropic's containment post (25 May 2026): an allowed domain is still an exfil channel (V).
**Recommendation:** keep Playwright MCP on the shared browser; per run give a fresh isolated context, no stored
logins, egress allowlist at the proxy, and approval cards for submit/pay actions. Effort S.

## 7. Sandboxes on this host

| Tech | Isolation | Overhead | Maturity / licence | Per-run network allowlist | Runs here? |
|---|---|---|---|---|---|
| bubblewrap (in use via SDK sandbox) | namespaces, shared kernel | very low | v0.13.1 upstream (host has 0.10.0) | no (needs proxy) | yes |
| Anthropic sandbox-runtime `srt` | bwrap + no netns + host HTTP/SOCKS proxy, seccomp for Unix sockets | very low | "Beta Research Preview", 0.0.83, Apache-2.0 (V) | **yes**, `allowedDomains`/`deniedDomains`; no TLS inspection, domain fronting possible (V) | yes — Neo sets it only for customer runs and the Claude Code harness (`customer-session.ts:114`, `claude-code-harness.ts:68`); `session-runner.ts:340` says the sandbox is "Absent for operator runs" |
| gVisor (`runsc`) | user-space kernel | CPU ~0 %, syscalls ~2×, file-heavy I/O up to 10–200× (V, SDK secure-deployment) | release-20261116.0, Apache-2.0 (V) | via Docker `--network none` + proxy socket | **yes** — systrap platform needs no virtualization (V, gvisor.dev) |
| Kata Containers | microVM | high | 4.4.0 (17 Nov 2026), Apache-2.0 | via proxy | **no** — VMs need CPU virtualization extensions (inferred from SDK doc; host has none) |
| Firecracker | microVM, <125 ms boot, <5 MiB (V) | high | v1.18.0, Apache-2.0 | vsock → host proxy | **no** — same inference (KVM) |
| Docker Sandboxes (`sbx`) | microVM per sandbox; deny-by-default egress; **host proxy injects credentials, raw values never enter the VM** (V) | — | host OS support NV | yes (`sbx policy`) | no (microVM; KVM requirement NV) |
| E2B self-hosted ("Embed") | Firecracker per sandbox | — | e2b-dev/runtime, Apache-2.0 | yes | **no — needs Linux KVM** (V) |
| Daytona OSS | — | — | **repo archived; development moved private (June 2026)**; last v0.190.0, AGPL-3.0 (V) | — | do not adopt |
**Recommendation:** keep srt/bwrap as the per-run fence and extend it (with its domain allowlist) to operator runs, which
have none today. Add
**gVisor runsc** for runs that execute untrusted code or customer content (Docker `--runtime=runsc --network none`
+ proxy socket). Ask the hosting provider about nested virtualization only if microVMs become a must. Effort M.

## 8. Keeping raw secrets from the model

| Pattern | Source |
|---|---|
| Proxy outside the boundary injects credentials; agent never sees them; proxy also allowlists and logs | V, code.claude.com/docs/en/agent-sdk/secure-deployment |
| `ANTHROPIC_BASE_URL` → local proxy adds the API key (plain HTTP) | V, same |
| Other HTTPS needs a TLS-terminating proxy + trusted CA (mitmproxy, Envoy `credential_injector`); Node `fetch` ignores `HTTP_PROXY` unless `NODE_USE_ENV_PROXY=1` | V, same |
| Custom MCP tool does the authenticated call outside the sandbox (e.g. git proxy) — no TLS interception | V, same |
| Placeholder secrets substituted at egress, per `allowed_hosts`, header-only by default; breaks SigV4 and token exchanges | V, platform.claude.com managed-agents/vaults (Managed Agents feature; for self-hosted, "run your own proxy") |
| Docker Sandboxes proxy injects credentials into headers | V, docs.docker.com/ai/sandboxes/security |
| Short-lived scoped tokens: GitHub App installation token, 1 h, limited repos + permissions | V, docs.github.com |
| Vault Agent: auto-auth, caching, templating, `exec` supervisor with env injection; API proxy deprecated → Vault Proxy | V, developer.hashicorp.com (Vault licence NV) |
**Recommendation:** first, MCP tools that make the authenticated call outside the sandbox (git, DB, deploy APIs) so
workers get handles, not keys; GitHub App 1-hour tokens for pushes. srt's proxy does no TLS inspection, so it cannot
inject HTTPS headers; header injection needs a TLS-terminating proxy (mitmproxy/Envoy) plus a CA trusted in the
sandbox — adopt only if a tool must call an API directly. `ANTHROPIC_BASE_URL` proxy for the model key is easy.
Effort M. Risk: the injecting proxy becomes the crown jewel; the containment post says custom proxies were the
weakest link (V).

## Not verified
CPU speed of Whisper large-v3/turbo and Omnilingual on this host; any WER for Iraqi Arabic or Sorani; Whisper Arabic
WER; Gemini/OpenAI Kurdish and Iraqi support; vendor data retention (OpenAI, ElevenLabs, Deepgram); Arabic TTS quality
(any engine), Chatterbox Arabic and CPU speed, XTTS licence terms; Nemotron ASR release date (06/04/2026 ambiguous);
which MCP revision claude.ai negotiates; Docker Sandboxes on Linux; `sendMessageDraft` rate limits; grammY 10.4 support;
Arabic in OpenAI/ElevenLabs/Deepgram TTS; Tasks support in MCP SDK 2.x; Omnilingual 300M/1B per-language CER; Agent
SDK computer/browser surface; Vault licence.
