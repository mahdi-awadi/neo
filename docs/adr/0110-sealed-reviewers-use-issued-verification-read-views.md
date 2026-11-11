# ADR 0110: sealed reviewers use issued verification read views

Status: local producer and approved capture images implemented and reviewed, 2026-11-11; production attachment remains open. Designed 2026-11-10. Extends ADR-0109; no runtime activation.

The private verification hub now selects a complete `WorkspaceVerificationBundle`, but no production sealed reviewer builds its `review` member. `reviewChange` launches an ordinary review worker in its input worktree. `runWorkspaceHelper('reviewer')` produces a consult answer, uses planner configuration, and cannot supply the verification review result. The main facade additionally requires the running workspace row's path to equal its binding path; neither a verification scratch tree nor a retired source's independent consumer clone meets that contract.

Use one engine-issued, revocable read-view capability, backed by the actual source producer and its registered public verification tree. Share the existing sealed SDK transport, bounded descriptor read/search implementation, governed fetch transport, and helper lifecycle machinery. Keep writable workspace authority unchanged. A discriminated read-view binding carries its real owner: a durable workspace attempt or durable consumer token, never a fabricated main-workspace record. Its readable root is the exact registered B tree; its canonical project and reviewed parent order remain separate identities. An opaque in-process registration is necessary in addition to TypeScript types: copied JSON, changed roots and unrelated ready trees confer no authority.

Reuse `reviewChange`'s prompt, schema-validated callback, first accepted answer, retry count, timeout, truncation and secret scrubbing. Introduce a narrow per-attempt transport adapter; the ordinary adapter remains the default. The sealed adapter exposes the same review schema through its sole engine server, with an engine-chosen tool name and read-tool vocabulary in the prompt. It launches a fresh child order through the configured `review` profile and rejects a result when cancellation, stale authority, instruction-observer failure or teardown failure makes the run unavailable, even if a callback arrived earlier. No summary or helper claim becomes a review result.

Rejected alternatives:

- Calling ordinary `reviewChange(runOrder)` from the private bundle: it restores host-worktree SDK authority.
- Treating consult text or `report` as review JSON: it changes the result protocol and model selection.
- A fake `MainWorkspace`, running order, or `WorkspaceResourceAttempt` for consumers: it contradicts durable retired-source ownership.
- Loosening the existing facade to accept any descendant/scratch path or optional `isCurrent` callback: it gives path strings or caller assertions authority.
- A second read/search implementation or separate sandbox: duplicates already tested descriptor and transport boundaries.
- A broad generic plugin/queue framework: there is one in-process engine and an existing durable owner/consumer lifecycle.

Each call revalidates source and exact tree identity before and after asynchronous work. Source holds survive all child SDK calls, governed I/O, final instruction refresh and teardown. An uncertain close prevents successful verification and leaves cleanup/recovery authoritative. Missing production hooks, scanner, materializer, contract reader, held-out source or fetch policy stays explicit unavailability; supplying functions alone does not prove a production bundle.

## Source attachment decision, 2026-11-11

The verifier classifies its primary B worktree at creation as the public verification tree and binds it to the reviewed order. Reproduction and held-out creation sites classify their separate trees explicitly. The existing private Git registry preserves this immutable engine metadata; an unclassified tree is never model-readable. The issuer requires the public classification as well as its existing exact object, revision and owner checks. Root aliases, caller key strings and matching SHA do not distinguish these trees: the private adapter intentionally maps their locations into the same owned scratch layout. Reject inferring authority from those strings or admitting every ready B tree, including a reproduction B tree.

Each real source owner constructs its completed review closure internally. Shared preparation reuses descriptor reads/search, private instruction snapshots, governed fetch and the existing child lifecycle. Parent model drain and verification child drain are distinct: fully drained finalizing sources may run their trusted verification reviewer, while model mutation/helper authority stays closed. Source disposal waits for review teardown; durable consumer release still requires the existing cleanup receipt and atomic effect. No second registry, fake workspace or generic queue is introduced. Implementation and acceptance details are in `../superpowers/plans/2026-11-11-wcca-review-source-attachment.md`.
