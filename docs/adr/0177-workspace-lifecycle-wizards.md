# ADR-0177 Workspace lifecycle wizards

**Status** Implemented for local verification on 2026-12-30.

## Context

Workspace portfolio tasks have an owner, work kind and acceptance criteria. The existing plan registry and card action queue an approved local plan. Starting from a product idea or importing a project required manual planning, file creation and task linkage.

## Decision

Use the operator's dev-only Workspace session and existing ledger for bounded question sets, observations, drafts, review bytes and prepare receipts. Reuse scoped Git checkout identity, accepted graph and environment facts, and the engine's descriptor-bound filesystem methods. The evidence reader recognizes an allowlist of paths and technologies and records verified information at exact revisions. Answers may override suggestions independently of the observations. No planner or provider call is needed to generate the review.

Prepare binds the review hash to the draft revision, generator, checkout, inventory, portfolio revision and exact artifact bytes. Persist the intent before exclusive file publication. Allow recovery of exactly matching output under the same identity. Reserve `plans/neo-<UUID>.md` for wizard plans so ordinary discovery and approval cannot authorize partial output. One ledger transaction registers the plan, binds its portfolio task and records its immutable receipt.

The existing versioned operator card authorizes an exclusive canonical main-lane order with the frozen work kind and human acceptance criteria. Scope and artifact validation run again at enqueue, launch and recovery. Identical ordinary delivery may advance only the wizard's linked plan version. New revisions of edited material require a fresh wizard review. Terminal entries may rotate out of the bounded resume list. Per-project identity receipts keep prepared projects discoverable in Workspace before the first order.

## Consequences

The experience works locally without changing project grants, provider selection, catalogue acceptance, verification policy, production targets or deployment configuration. Generated policy and catalogue files still follow the committed source and acceptance workflows. A new project begins in an unborn Git repository. The task earns verification only after real source, policy, verification and acceptance evidence exists. Recovery refuses conflicting bytes, path aliases and replacement checkouts. Local fixtures do not establish deployment, live operation or measured savings.
