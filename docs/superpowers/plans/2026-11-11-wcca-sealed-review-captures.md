# W8 checkpoint: approved capture images for sealed verification review

Built locally in `d4d915f`, 2026-11-11. ADR-0111 extends ADR-0110 and the sealed-review producer plan of 2026-11-10.
Read source directly; no index, models, network, publication, CI launch, daemon wiring or restart.
Inspected working HEAD `84dbc48` (parent brief named the earlier `03707d4` checkpoint).

## Existing seams and outcome

- `main-workspace-review.ts:68` refuses UI/capture inputs; `:57` serializes every MCP result as text.
  Its existing register/admit/view/drain/observer/dispose sequence already rejects stale early callbacks.
- `verify-producers.ts:253` owns capture validation and private `putBytes`, and `:343` builds the real
  review input. `verify.ts:555` creates fresh contexts with the same verification input identity; do
  not key a capture registry by the transient context object. `makeProducers` is the shared seam.
- `verify-hub.ts:175` owns the real descriptor-anchored store. There is no read capability today.
  `EvidenceStore` in `verify-producers.ts:26` exposes only `put` and optional `putBytes`.
- `worker-tool-output.ts:75` preserves non-text MCP blocks. The current serialization wrapper, not
  this preservation logic, is the immediate image-loss problem. Its text artifact includes the whole
  response if text is compacted; keep capture metadata small so image results need no artifact.
- `review.ts:103` owns prompt wording; `:156` onward owns the callback/retry seam. Retain ordinary
  reviewer semantics, configured review model/effort, schema, first accepted answer and spend rules.

Outcome: an existing successful capture producer can feed a sealed reviewer real bounded PNG/JPEG
MCP content from its engine store, with no model-selectable filesystem reference. This is neither
engine-generated screenshot production nor full production bundle attachment.

## Ownership for the next implementer

Own new `src/engine/review-captures.ts`, `tests/review-captures.test.ts`; narrow edits to
`verify-producers.ts`, the `createEvidenceStore` section of `verify-hub.ts`, `review.ts`,
`main-workspace-review.ts`, `main-workspace-profile.ts`, and their tests. Add focused tests in
`tests/session-runner-tool-output.test.ts` and `tests/worker-tool-output.test.ts`; only change the
shared output hook if the real image-path test proves a defect. The real store's existing tests are
in `tests/verify-producers.test.ts`/`tests/verify-hub.test.ts`.

You are not alone in the codebase: preserve concurrent edits. Do not edit dispatch, governance,
runtime, replay, queue, main-checkout or ledger migrations. Avoid hub orchestration changes: the hub
already constructs one `makeProducers` map with the real store and forwards `ReviewInput` to the
bundle reviewer. Keep this adapter behind that existing seam.

## One authority seam, implemented with TDD

1. **Store receipt and bounded read.** Add an optional opaque persisted-capture receipt to successful
   store results; ordinary fake stores and ordinary review remain compatible. Real `putBytes` issues
   a frozen object registered in a private WeakMap only after successful publication. Its entry pins
   the real store instance, exact resolved root/order directory and file identities, order id, hash,
   byte length and detected PNG/JPEG MIME. Keep the persisted `ref` for durable evidence; never make
   the receipt enumerable evidence or reconstruct it from `ref`. Expose an engine-only receipt read
   operation, taking the receipt and positive integer byte limit, not a path or caller reader.
   Reuse/extract the store's no-follow descriptor primitives. Read at most limit+1, reject nonregular
   files, hardlinks, symlinks, parent/name replacement, changed identity/size/hash/MIME and truncation.
   Validate before and after reading; close every descriptor. Pin the issuance root even when the live
   directory callback later changes. Do not cache all capture bytes or retain open FDs across an SDK run.
   Use `fileKind`'s existing catalogue for PNG/JPEG recognition; no new format parser or decoder.

2. **Producer-approved batch.** Within each `makeProducers` instance, share a private WeakMap keyed
   by the real `ctx.input`; capture entries also pin order, `head`, worktree and immutable configured
   limits. Only the capture producer may populate it, after all manifest/coverage/hash/store checks
   and error/request regression checks pass. Collect receipts directly from store returns; never
   discover them by matching free-form `Evidence.ref` later. Missing receipt support means unavailable
   for sealed images, without breaking ordinary legacy stores. Store a frozen opaque approved batch
   in a registry; only its engine assertion/launch operations expose approved metadata/read access.
   Pass that batch on an optional engine-only `ReviewInput` field from `reviewProducer`, and clear the
   producer association after its awaited review settles. No raw image bytes, receipt or capability
   goes into persisted `Evidence`, logs or prompts. Partial/failed capture production issues no batch.
   A retained capability must be revoked after the complete review (including retries); no deletion
   of durable evidence or change to existing overall-pass inbox cleanup is needed.

3. **Bind to real source and child.** A sealed launch accepts the opaque batch only if its exact
   order, public B revision and tree path match `assertWorkspaceReadView`. Verify the public capture
   evidence set and listed legacy capture refs agree with the approved batch, including hashes;
   private capture evidence is excluded from both approved inputs and prompt lists. Fix the existing
   `reviewProducer` capture-ref filter to exclude private evidence. Neither `workKind === 'ui'` nor
   a nonempty caller list establishes approval. UI without approved captures, any required/listed
   captures without a matching batch, forged/cloned capabilities and stale source all remain explicit
   review unavailability before SDK construction. Feature work with approved captures must also use
   this path. A feature review with no capture requirement keeps the existing text-only behavior.

4. **Launch catalogue and protocol.** After admission and view issuance, open a child-scoped capture
   session with fresh random handles; its registry is bound to the exact view and child order id.
   Build the actual SDK/ledger child task with the existing `reviewPrompt` plus an optional engine
   capture catalogue: bounded JSON-quoted names/locale/phase/direction, handle, MIME and hash, no host
   paths. Do this before recording the child order, and on every retry; the existing shared review
   prompt is currently constructed before attempts, so do not reuse old handles from that string.
   For sealed input, never include the ordinary `Captures (Read these files)` section. Prompt says
   call `mcp__neo_workspace__workspace_capture` for each handle, check UI RTL/LTR requirements, then
   call `mcp__neo_workspace__review`. Preserve ordinary prompt wording and all result parsing.
   Add the tool only to the sealed verification branch, not informational helper reviewers or leads.
   Its strict schema is exactly `{handle: <engine handle string>}`; reject path/ref/url/order/root,
   MIME overrides, arrays and unknown fields. The sole engine server returns the installed MCP
   `CallToolResult` shape `{content:[{type:'image',data:<base64>,mimeType:'image/png'|'image/jpeg'}]}`.
   Keep text read/search serialization unchanged. Do not JSON.stringify this image result, emit a
   resource link/data URL, or grant native Read. No new SDK/settings/MCP authority.

5. **Bound delivery and acceptance.** Reuse `cfg.captures.maxFiles/maxBytes`, validate safe positive
   integers and safe aggregate/base64 arithmetic. One response contains one image: raw bytes <=
   maxBytes and base64 length <= `4 * ceil(maxBytes / 3)`. Bound aggregate distinct raw bytes by
   maxFiles * maxBytes; serialize capture reads and avoid pre-encoding the batch. Deduplicate exact
   stored images while retaining all manifest labels; deliver each distinct handle at most once per
   child, including concurrent requests. Duplicate reads give a small already-delivered result and
   cannot add image payload repeatedly. Unsupported or SDK-rejected image data yields unavailable,
   never a fabricated image/pass. This checkpoint preserves existing signature-based validation;
   it does not claim decoding, pixel safety or proof that pixels depict the claimed revision.
   Mark delivered only after a successful typed result is ready and view/batch remain current. A
   `review` call before all required handles are delivered returns a bounded tool error without invoking
   `onReview`; the model may read the missing handles and retry the real callback. Count failures as
   unavailable when necessary, not as task deficiencies. The engine proves delivery, not cognition.

6. **Lifetime and output hooks.** Capture calls join the existing facade call/drain set and use its
   cancellation. Recheck receipt, batch and view before/after awaited work and before callback/final
   acceptance. Parent finalizing/consumer-token authority remains with the existing view issuer.
   Abort/teardown waits for in-flight reads before revocation/unregister; no source release or lock
   held across model work. Successful observation/disposal remains mandatory after an early callback.
   Retries use fresh child handles/delivery budgets; a previous child's handle must fail even for the
   same batch. Ensure actual PostToolUse receives image blocks unchanged with output limits enabled
   and a base64 body much larger than text maxChars. Image results should contain no large text block,
   so no base64 text artifact is written. Do not disable output bounds globally or add a name-only bypass.

## Acceptance tests, red first

- Real store receipt + real capture producer + real MCP server + fake SDK stream succeeds for a UI
  before/after AR/EN batch. Decode returned base64 and compare exact stored bytes/hash and MIME. Delete
  the inbox before review; approved store images still work. Canonical A, public B and store differ.
- Real runner SDK options and PostToolUse hook preserve a valid image larger than maxChars exactly;
  artifact writer is not called for that response. MCP tools/list schema, canUseTool and prompt names
  agree; native Read, ambient plugins, wrong server and nonsealed helper capture calls remain denied.
- Empty callback before required deliveries is rejected; after every distinct approved image, it can
  succeed. Prose, partial delivery, invalid image/store failure and transport failure never pass.
- Forge/copy batch or receipt; add private/unapproved evidence; swap hash/order/B tree/store; pass a
  raw ref/path; reuse a handle across concurrent children or retries: all refuse without leaking bytes.
- Replace store parents/files, symlink/hardlink, grow file during read, change bytes with same size,
  remove evidence, mutate caller byte arrays or change configured store directory: bounded refusal or
  the exact pinned original, never another directory. Close all descriptors on success/error/abort.
- Boundary tests for count, raw bytes, base64 expansion, invalid numeric limits, aggregate arithmetic,
  duplicate manifest images and parallel repeat requests. Preserve existing missing locale/RTL/before,
  failed-request/console-regression and overall-pass cleanup semantics.
- Cancel/stale view while reading and after early callback, final observation/disposal failure and
  owner consumer release: unavailable with drain before revocation. Admission hold constructs no SDK.
  Ordinary review retries/schema/scrubbing and text-only sealed reviews remain unchanged.

Run focused capture/store/producer/review/profile/output-hook tests and `bunx tsc --noEmit`. Root owns
coupled/full `bun test` validation before the checkpoint is called built. No model/network experiment
is required. Review must examine the real producer-to-SDK chain, not callback-only mocks.

Open after this checkpoint: actual W8 runtime/consumer production preparation, scanner/materializer,
contract/held-out/fetch composition and complete hub attachment. Their missing implementations remain
unavailable. This plan authorizes local source/tests only; publication and activation remain separate.

## Completed local checkpoint

- [x] Store-issued opaque capture receipt and bounded descriptor read.
- [x] Producer-only approved batch, exact order/public-B/evidence binding and revocation.
- [x] Fresh child handles, typed MCP image content and required-delivery callback gate.
- [x] Bounded distinct delivery, retries, cancellation, freshness and final observer/disposal checks.
- [x] Installed output-hook preservation and canonical/text-only compatibility.
- [x] Failing-first regressions, configured planner final approval and root local checkpoint `d4d915f`.

Worker207 tests/1,225 assertions and full typecheck0; independent reviewer65 tests/590 assertions; root230 tests/1,535 assertions across10 files and full typecheck0. Logs `/tmp/neo-wcca-capture-lead-tests.log` and `/tmp/neo-wcca-capture-lead-tsc.log`. Diff check0. Commit hook reports Docker unavailable, not scanner clearance. Full suite and actual production source/factory attachment remain open. No publication/activation.
