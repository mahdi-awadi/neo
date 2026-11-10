# W8 owned consumer execution plan

Spec: `../specs/2026-11-10-wcca-w8-owned-consumers.md`; ADR-0109. Configured planner designed three sequential seams. Local source/tests/commits only; no runtime migration or publication.

- [ ] **Ledger producer:** domain tokens/records, append migration29 without modifying1–28, narrow transactional admission/state/container methods, source/lineage/eligibility/plan checks, consumer holds and graph retention, bounded recovery projection and pure config pacing. Failing-first migration/ledger/config tests; typecheck; configured planner review; local checkpoint.
- [ ] **Resource/source producer:** parameterize the existing owned-container algorithm behind a store; preserve workspace wrappers and labels. Add distinct consumer identity/store wrappers, extract owned layout/bundle helpers, retained/released source preparation, exact cleanup and boot reconciliation. Existing resource tests remain; add foreign/stale/crash/branchB-vs-canonicalA/dirty/lease tests. Review and checkpoint.
- [ ] **Effect consumers:** complete hub bundles and global plan resolver acquire the hold before reading. Clean resources before atomic token+order/plan-version validation, local effect and release-last transaction. Wire source holds into queue/capacity/recovery; no new queue. Test crash/retry/observe/Execute/stale finalizers; review and checkpoint.

Rejected: reopening completed finalization; changing retired work back to running; in-memory-only holds; fake workspace rows; copying the container lifecycle; host execution or a second queue/artifact store. Actual Docker/full-suite acceptance remains an explicit operational gate.
