# 0188 · Bind a plan approval to one exact build

2026-12-31 · #2381, continuing #2379 · extends ADRs 0034 and 0036

The review hash deliberately ignores progress ticks. Older cards can have only
that hash. Inferring approval from it, a filename, a sent card or a historical
status could authorize bytes the operator never saw.

Use the existing SQLite ledger to bind an ordinary plan's exact version, bytes
and location to its execution todo in the same transaction that queues it.
Reserve each Telegram attachment version before upload so a later revision cannot reuse it.
Revalidate the binding to the current plan and file at queue release and immediately before the provider starts.
Use canonical placement when the private runtime is unavailable. Best-of-N
members use the original todo's approval through their live group and verify
their owned workspace and exact plan bytes through its confined reader at
startup. Siblings receive no independent approval receipt.
Keep the wizard's existing reviewed scope and admission checks. A held writer
can resume only from the current matching review. Preserve prior approvals as
history and require fresh evidence for a new build.

A separate receipt store would split the queue and approval commit across two
failure domains. An in-memory grant would disappear on recovery. Retrofitting
an exact hash from today's file onto an older approval would invent evidence.
