# ADR 0111: sealed review captures use store-issued handles

Status: designed, 2026-11-11; no implementation or runtime activation. Extends ADR-0110.

The sealed reviewer refuses image-dependent reviews. Its text-only MCP wrapper cannot deliver images,
and `ReviewInput.captures` contains file references, not authority. The existing capture producer
already validates the manifest, locale coverage, image signatures, byte limits and hashes, then
copies private captures into the real `EvidenceStore`. Preserve that producer and store.

Add an opaque store-issued receipt for a persisted capture and a verification-scoped approved capture
batch issued only after the existing producer succeeds. Neither receipt nor batch is reconstructed
from evidence JSON, paths, matching hashes or a caller-supplied reader. The real store owns bounded,
descriptor-confined reading and verifies the exact stored entry. The batch binds approved receipts
to the actual verification input, public B revision/tree, order and frozen capture limits. The sealed
reviewer binds it to its issued read view and exposes only random child-scoped handles through one
`workspace_capture({handle})` tool. The response is an MCP image block, never a path, resource URI,
data URL in text, or JSON-encoded base64 text.

Reuse the installed MCP `CallToolResult` image shape, the file-kind catalogue, existing capture
policy/limits, and sealed child lifecycle. Count and byte limits apply before allocation/encoding;
each distinct stored image can be delivered once per child. Every required image must have been
delivered successfully before accepting the real review callback. Final owner/view/batch validation,
instruction observation and teardown still gate acceptance. Retries get new handles and delivery
state. Existing ordinary reviewers keep their current file interface.

Rejected alternatives:

- Native `Read`, exposing evidence-directory mounts, or accepting a tool path/ref: restores filesystem
  authority the sealed transport deliberately removed.
- Resolving arbitrary evidence JSON against the store, even by hash: possession of text does not prove
  this verification's producer approved this image.
- Keeping another byte cache or image store: duplicates persistence and retention, and multiplies
  memory use; the existing store can provide bounded reads of its own receipts.
- Serializing image content into the existing text wrapper or a tool-output artifact: the model does
  not receive an image. Real image blocks already survive the ordinary output hook.
- Trusting the prompt to require image inspection: an early callback otherwise accepts unseen evidence.
- A browser/capture generator, image-transcoding service, queue or new database: this checkpoint
  transports already-produced approved PNG/JPEG captures; those systems add no needed authority.

Implementation and TDD ownership are in
`docs/superpowers/plans/2026-11-11-wcca-sealed-review-captures.md`. This closes only the capture adapter
checkpoint. Production source/resource composition and activation remain separate and unauthorized.
