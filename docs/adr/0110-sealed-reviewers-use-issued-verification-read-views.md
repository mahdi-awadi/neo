# ADR 0110: sealed reviewers use issued verification read views

Status: local producer implemented and reviewed, 2026-11-11; production attachment and capture images remain open. Designed 2026-11-10. Extends ADR-0109; no runtime activation.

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
