# ADR 0182 · Task-scoped continuity and offline intelligence trials

- Date 2026-12-30
- Status Accepted for local implementation and evaluation
- Roadmap #13, points 34–36

Codebase Memory remains Neo's structural map. SQLite and Qdrant history, ADRs, project auto-memory and operator settings remain the sources of project context. A listed Codebase Memory map is usable for navigation. A missing fingerprint, failed rebuild or HEAD movement makes the map unverified. Neo records a successful refresh only if the project is listed after the rebuild and HEAD matches the pre-build fingerprint. Current source governs edits, including dirty files and disagreements with the map. The warm lookup still shares overlapping list reads, rebuilds remain serialized, and dispatch waits up to 150 ms.

A queued canonical task can reuse the latest SDK session only when its ledger order is for the same project folder and sub-project chat, its todo is the same task or a recorded ancestor, and the SDK provider and Claude billing mode match. Legacy orders without those facts start fresh. Neo checks the accepted session again after pre-launch waits and avoids an unrelated digest or handoff note. A pending note also needs the same durable order lineage and current file identity. A prior worker still running holds unrelated work in the queue. Interactive session routing, private workspace continuations, authorized PR forks and model/context transition policy keep their existing entry points. Neo picks up task-relevant history and project notes as configured.

The trial uses an explicit developer CLI to import bounded, pinned Serena or Hindsight outputs. A local TypeScript language service confirms Serena candidates inside an operator-listed set of current tracked files. Hindsight recall returns document IDs only. Neo resolves eligible IDs from the existing accepted policy, checked revision and verification contract. The importer adds no daemon dependency, worker tool, provider call or memory writer. Equal accuracy in the fixed comparison leaves both trials off by default. See [running and evaluating the trials](../intelligence-trials.md).
